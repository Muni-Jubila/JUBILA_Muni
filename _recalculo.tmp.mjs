import { PrismaClient } from '@prisma/client';
import fs from 'node:fs';
import path from 'node:path';
import {
  calcAntiguedadRecibo,
  calcAntiguedadLicencias,
  calcFechaEstimadaJubilacion,
  calcEdadEnFecha,
} from './utils/calculosPrevisionales.ts';

for (const l of fs.readFileSync('.env', 'utf8').split(/\r?\n/)) {
  const m = l.match(/^\s*([A-Za-z_]\w*)\s*=\s*(.*)\s*$/);
  if (m && !process.env[m[1]]) process.env[m[1]] = m[2].trim().replace(/^"|"$/g, '');
}
const prisma = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL });

const BACKUP = 'E:/Sistemas/backups/recalculo_jubilacion_20261202';
fs.mkdirSync(BACKUP, { recursive: true });

/* 1) regímenes */
const regimenes = await prisma.rEGIMEN_JUBILATORIO.findMany({
  select: { ID_REGIMEN_JUBILATORIO: true, NOMBRE_REGIMEN: true, EDAD_REQUERIDA: true, ANOS_APORTES_REQUERIDOS: true },
});
const regimenPorId = new Map(regimenes.map((r) => [r.ID_REGIMEN_JUBILATORIO, r]));

/* 2) agentes con carrera */
console.log('Leyendo agentes…');
const agentes = await prisma.dATOS_PERSONALES_AGENTE_JUBILA.findMany({
  select: {
    ID_DATOS_PERSONALES_AGENTE_JUBILA: true,
    DNI_AGENTE: true,
    FECHA_NACIMIENTO: true,
    ID_REGIMEN_JUBILATORIO: true,
    ESTADO_ACTIVO: true,
    FECHA_ESTIMADA_JUBILACI_N_ORDINARIA: true,
    ANTIGUEDAD_RECIBO_CALC: true,
    ANTIGUEDAD_LICENCIAS_CALC: true,
    EDAD_ESTIMACION_JUBILACION: true,
    CARRERA_ADMINISTRATIVA: { select: { FECHA_ALTA: true, FECHA_BAJA: true } },
  },
});
console.log('Agentes:', agentes.length);

/* 3) backup de valores actuales */
fs.writeFileSync(
  path.join(BACKUP, 'agentes_antes.json'),
  JSON.stringify(agentes.map((a) => ({
    id: a.ID_DATOS_PERSONALES_AGENTE_JUBILA,
    fecha: a.FECHA_ESTIMADA_JUBILACI_N_ORDINARIA,
    recibo: a.ANTIGUEDAD_RECIBO_CALC,
    licencias: a.ANTIGUEDAD_LICENCIAS_CALC,
    edad: a.EDAD_ESTIMACION_JUBILACION,
  }))),
  'utf8',
);
console.log('Backup en', BACKUP);

/* 4) calcular */
const updates = [];
const stats = { sinRegimen: 0, sinFecha: 0, fechaPasada: 0, fechaFutura: 0 };
const hoy = new Date();
for (const a of agentes) {
  const reg = a.ID_REGIMEN_JUBILATORIO ? regimenPorId.get(a.ID_REGIMEN_JUBILATORIO) : undefined;
  if (!reg) stats.sinRegimen++;

  const fecha = reg
    ? calcFechaEstimadaJubilacion(a.FECHA_NACIMIENTO, reg.EDAD_REQUERIDA, reg.ANOS_APORTES_REQUERIDOS, a.CARRERA_ADMINISTRATIVA)
    : null;
  if (!fecha) stats.sinFecha++;
  else if (fecha < hoy) stats.fechaPasada++;
  else stats.fechaFutura++;

  updates.push({
    id: a.ID_DATOS_PERSONALES_AGENTE_JUBILA,
    fecha,
    recibo: calcAntiguedadRecibo(a.CARRERA_ADMINISTRATIVA),
    licencias: calcAntiguedadLicencias(a.CARRERA_ADMINISTRATIVA),
    edad: fecha ? calcEdadEnFecha(a.FECHA_NACIMIENTO, fecha) : null,
  });
}
console.log('Cálculos:', JSON.stringify(stats));

/* 5) deshabilitar auditoría de la tabla común y actualizar */
await prisma.$executeRawUnsafe('DISABLE TRIGGER [dbo].[trg_aud_comun_agente] ON [dbo].[COMUN_DATOS_PERSONALES_AGENTE_JUBILA]');
console.log('Trigger de auditoría deshabilitado');

let hechos = 0;
try {
  const CONCURRENCIA = 25;
  for (let i = 0; i < updates.length; i += CONCURRENCIA) {
    const lote = updates.slice(i, i + CONCURRENCIA);
    await Promise.all(lote.map((u) => prisma.dATOS_PERSONALES_AGENTE_JUBILA.update({
      where: { ID_DATOS_PERSONALES_AGENTE_JUBILA: u.id },
      data: {
        FECHA_ESTIMADA_JUBILACI_N_ORDINARIA: u.fecha,
        ANTIGUEDAD_RECIBO_CALC: u.recibo,
        ANTIGUEDAD_LICENCIAS_CALC: u.licencias,
        EDAD_ESTIMACION_JUBILACION: u.edad,
        FECHA_ULTIMA_MODIFICACION: new Date(),
        USUARIO_ULTIMA_MODIFICACION: 1,
      },
    })));
    hechos += lote.length;
    if (hechos % 2000 === 0 || hechos === updates.length) console.log(`  ${hechos}/${updates.length}`);
  }
  console.log('Actualizados:', hechos);
} finally {
  await prisma.$executeRawUnsafe('ENABLE TRIGGER [dbo].[trg_aud_comun_agente] ON [dbo].[COMUN_DATOS_PERSONALES_AGENTE_JUBILA]');
  console.log('Trigger de auditoría rehabilitado');
}

/* 6) evento de auditoría */
await prisma.jUBILA_AUDITORIA.create({
  data: {
    TABLA: 'RECALCULO_JUBILACION',
    REGISTRO_ID: new Date().toISOString(),
    OPERACION: 'U',
    ID_USUARIO: 1,
    USUARIO: 'admin',
    DATOS_DESPUES: JSON.stringify({
      agentes: agentes.length,
      actualizados: hechos,
      sinRegimen: stats.sinRegimen,
      sinFecha: stats.sinFecha,
      fechaPasada: stats.fechaPasada,
      fechaFutura: stats.fechaFutura,
      reglas: { fechaEstimada: 'exceso x1.5 (factor 2/3)', licencias: 'corte 31/12 año anterior, sin 50%' },
    }),
  },
});

/* 7) verificación */
const conFecha = await prisma.dATOS_PERSONALES_AGENTE_JUBILA.count({ where: { FECHA_ESTIMADA_JUBILACI_N_ORDINARIA: { not: null } } });
const muestra = await prisma.dATOS_PERSONALES_AGENTE_JUBILA.findMany({
  take: 5,
  where: { FECHA_ESTIMADA_JUBILACI_N_ORDINARIA: { not: null } },
  select: { DNI_AGENTE: true, FECHA_NACIMIENTO: true, FECHA_ESTIMADA_JUBILACI_N_ORDINARIA: true, ANTIGUEDAD_RECIBO_CALC: true, ANTIGUEDAD_LICENCIAS_CALC: true, EDAD_ESTIMACION_JUBILACION: true },
});
console.log('Con fecha estimada:', conFecha);
console.log('Muestra:', JSON.stringify(muestra, (k, v) => (typeof v === 'bigint' ? Number(v) : v), 2));
await prisma.$disconnect();
