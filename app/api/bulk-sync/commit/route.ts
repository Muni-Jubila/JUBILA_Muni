/**
 * app/api/bulk-sync/commit/route.ts
 *
 * Endpoint de COMMIT: recibe el resultado del análisis aprobado por el usuario
 * y ejecuta los INSERT/UPDATE dentro de una transacción Prisma.
 *
 * GARANTÍAS:
 * - Todo o nada: si falla alguna operación → ROLLBACK automático
 * - NO borra registros
 * - Recalcula y persiste los campos derivados para todos los agentes
 * - Ejecuta primero Datos Personales, luego Carrera Administrativa
 *
 * Método: POST
 * Body: JSON con AnalysisResult
 */

import { NextRequest, NextResponse } from 'next/server'
import { gunzipSync } from 'node:zlib'
import { prisma } from '@/lib/prisma'
import { Prisma } from '@prisma/client'
import { calcEdadActual } from '@/lib/bulk-sync/processors'
import type {
  AnalysisResult,
  CommitApiResponse,
  DpRowActualizada,
  CaRowActualizada,
} from '@/lib/bulk-sync/types'
import { getAuthenticatedSession } from '@/lib/auth-session'
import { getRequestAuditContext, setAuditContext } from '@/lib/auditoria'
import {
  calcAntiguedadRecibo,
  calcAntiguedadLicencias,
  calcEdadEnFecha,
  calcFechaEstimadaJubilacion,
  type FaseCarrera,
} from '@/utils/calculosPrevisionales'

export const runtime = 'nodejs'
export const maxDuration = 300

const MAX_ANALISIS_DESCOMPRIMIDO = 128 * 1024 * 1024

// ── Límite de parámetros de SQL Server ────────────────────────────────────────
// SQL Server acepta un máximo de 2100 parámetros por request: cada
// CAST(${...}) de una sentencia UPDATE ... FROM (VALUES ...) es un parámetro,
// y en un createMany() cada columna de cada fila también lo es. Superar ese
// límite hace fallar el request con el error 8003 ("The incoming request has
// too many parameters"), que Prisma envuelve como P2010.
// Por eso cada tamaño de lote se CALCULA a partir de un presupuesto de
// parámetros, con margen para los slots que consume el driver.
const MAX_PARAMETROS_SQLSERVER = 2100
const MARGEN_PARAMETROS = 10

/** Filas por sentencia según los parámetros que consume cada fila, más los
 *  fijos de la sentencia, para quedar bajo el límite de SQL Server. */
function filasPorLote(paramsPorFila: number, paramsFijos = 0): number {
  return Math.max(1, Math.floor((MAX_PARAMETROS_SQLSERVER - MARGEN_PARAMETROS - paramsFijos) / paramsPorFila))
}

// PASO 2 (UPDATE de datos personales): 15 CAST por fila + 1 fijo (USUARIO_ULTIMA_MODIFICACION).
// Si agregás o quitás columnas del VALUES, actualizá el 15.
const FILAS_SQL_DP = filasPorLote(15, 1)
// PASO 4 (UPDATE de carrera administrativa): 3 CAST por fila, sin parámetros fijos.
const FILAS_SQL_CA = filasPorLote(3)
// Recálculo de derivados (post-commit): 5 CAST por fila + 1 fijo (USUARIO_ULTIMA_MODIFICACION).
// Lotes grandes y ejecución secuencial: UNA sola consulta en vuelo por vez.
const FILAS_SQL_RECALCULO = filasPorLote(5, 1)
// PASO 1 (createMany de datos personales): 23 columnas por fila.
const FILAS_CREATE_DP = filasPorLote(23)
// PASO 3 (createMany de carrera administrativa): 4 columnas por fila.
const FILAS_CREATE_CA = filasPorLote(4)

/** Divide un array en lotes de tamaño `size`. */
function chunk<T>(arr: readonly T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size))
  return out
}

// Flag en memoria para prevenir doble ejecución accidental
let isRunning = false

function nowStr(): string {
  const now = new Date()
  const dd = String(now.getDate()).padStart(2, '0')
  const mm = String(now.getMonth() + 1).padStart(2, '0')
  const hh = String(now.getHours()).padStart(2, '0')
  const min = String(now.getMinutes()).padStart(2, '0')
  return `${dd}/${mm}/${now.getFullYear()} ${hh}:${min}`
}

export async function POST(request: NextRequest): Promise<NextResponse<CommitApiResponse>> {
  const session = await getAuthenticatedSession()
  if (!session || !session.jubila) {
    return NextResponse.json({ ok: false, error: 'Sesión inválida o vencida.' }, { status: 401 })
  }
  if (session.role !== 'ADMIN') {
    return NextResponse.json({ ok: false, error: 'No autorizado. La carga masiva requiere rol ADMIN.' }, { status: 403 })
  }

  // ── Prevenir doble ejecución ────────────────────────────────────────────────
  if (isRunning) {
    return NextResponse.json(
      { ok: false, error: 'Ya hay una actualización en curso. Esperá a que termine.' },
      { status: 409 },
    )
  }

  isRunning = true
  // Fase actual para mensajes de error honestos (#1 transacción con rollback real,
  // #2 recálculo post-commit donde los cambios YA quedaron guardados).
  let faseActual: 'transaccion' | 'recalculo' = 'transaccion'
  const t0 = Date.now()
  try {
    // ── Leer análisis del body ──────────────────────────────────────────────
    let analysis: AnalysisResult
    try {
      const contentType = request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase()
      if (contentType === 'application/gzip') {
        const comprimido = Buffer.from(await request.arrayBuffer())
        const json = gunzipSync(comprimido, { maxOutputLength: MAX_ANALISIS_DESCOMPRIMIDO })
        analysis = JSON.parse(json.toString('utf8')) as AnalysisResult
      } else {
        analysis = (await request.json()) as AnalysisResult
      }
    } catch {
      return NextResponse.json(
        { ok: false, error: 'Body inválido, comprimido corrupto o análisis superior a 128 MB.' },
        { status: 400 },
      )
    }

    if (!analysis?.datosPersonales || !analysis?.carreraAdministrativa) {
      return NextResponse.json({ ok: false, error: 'Análisis inválido o incompleto.' }, { status: 400 })
    }

    // ── Rechazar si hay errores críticos ────────────────────────────────────
    if (analysis.tieneErroresCriticos) {
      return NextResponse.json(
        { ok: false, error: 'El análisis contiene errores críticos. Corregí los archivos antes de confirmar.' },
        { status: 400 },
      )
    }

    const { datosPersonales: dp, carreraAdministrativa: ca } = analysis

    // Contadores finales
    let dpInsertados = 0
    let dpActualizados = 0
    let dpSinCambios = dp.sinCambios
    let dpErrores = 0
    let caInsertadas = 0
    let caActualizadas = 0
    let caSinCambios = ca.sinCambios
    let caErrores = 0

    const ipOrigen =
      request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
      request.headers.get('x-real-ip')?.trim() ||
      null

    // ── Transacción principal (forma arreglo) ───────────────────────────────
    // La forma arreglo $transaction([...]) envuelve TODAS las operaciones
    // (incluidas las $executeRaw) en UNA sola transacción real, con rollback
    // íntegro ante cualquier fallo. Funciona igual con SQL Server y PostgreSQL.
    //
    // El contexto de auditoría va PRIMERO: los triggers leen SESSION_CONTEXT
    // en la misma conexión, por eso no puede ejecutarse en otra transacción.
    const operaciones: Prisma.PrismaPromise<unknown>[] = [
      prisma.$executeRaw(Prisma.sql`EXEC sys.sp_set_session_context @key = N'usuario_id', @value = ${session.userId}`),
      prisma.$executeRaw(Prisma.sql`EXEC sys.sp_set_session_context @key = N'sistema', @value = N'JUBILA'`),
    ]
    if (ipOrigen) {
      operaciones.push(
        prisma.$executeRaw(Prisma.sql`EXEC sys.sp_set_session_context @key = N'ip', @value = ${ipOrigen}`),
      )
    }
        // ────────────────────────────────────────────────────────────────────
        // PASO 1: Insertar nuevos agentes en DATOS_PERSONALES_AGENTE_JUBILA
        // (batch: createMany en lugar de insert 1x1)
        // ────────────────────────────────────────────────────────────────────
        if (dp.nuevas.length > 0) {
          const nuevosData = dp.nuevas.map((row) => {
            const fechaNac = new Date(row.fechaNacimientoISO)
            return {
              // El schema permite NULL para conservar filas sin DNI.
              DNI_AGENTE: row.dni as string,
              NOMBRE_AGENTE: row.nombre,
              APELLIDO_AGENTE: row.apellido,
              SEGUNDO_NOMBRE_AGENTE: row.segundoNombre || null,
              SEGUNDO_APELLIDO_AGENTE: row.segundoApellido || null,
              FECHA_NACIMIENTO: fechaNac,
              SECRETARIA: row.secretaria || null,
              PROGRAMA: row.programa || null,
              CARGO: row.cargo || null,
              SEXO: row.sexo || null,
              ESTADO_ACTIVO: row.estadoActivo,
              CUIL: row.cuil || null,
              NUMERO_TELEFONO: row.telefono || null,
              CORREO_ELECTRONICO: row.correo || null,
              ID_REGIMEN_JUBILATORIO: row.idRegimen,
              // Los derivados se recalculan al finalizar la carga (post-commit)
              FECHA_ESTIMADA_JUBILACI_N_ORDINARIA: null,
              EDAD_ESTIMACION_JUBILACION: row.idRegimen ? calcEdadActual(fechaNac) : null,
              ANTIGUEDAD_RECIBO_CALC: '0 Años, 0 Meses, 0 Días',
              ANTIGUEDAD_LICENCIAS_CALC: '0 Años, 0 Meses, 0 Días',
              FECHA_INICIO_CREACION_DATOS_PERSONALES: new Date(),
              USUARIO_CREACION: session.userId,
              FECHA_ULTIMA_MODIFICACION: new Date(),
              USUARIO_ULTIMA_MODIFICACION: session.userId,
            }
          })
          // Un createMany por lote: cada INSERT multi-fila respeta el
          // presupuesto de parámetros de SQL Server (PASO 1 se ejecuta
          // completo dentro de la misma transacción, con rollback íntegro).
          for (const lote of chunk(nuevosData, FILAS_CREATE_DP)) {
            operaciones.push(
              prisma.dATOS_PERSONALES_AGENTE_JUBILA.createMany({ data: lote }),
            )
          }
          dpInsertados = nuevosData.length
        }

        // ────────────────────────────────────────────────────────────────────
        // PASO 2: Actualizar agentes existentes en DATOS_PERSONALES_AGENTE_JUBILA
        // UPDATE MASIVO con CAST explícito por columna (evita que el type
        // inference de VALUES, que con NULLs puede equivocarse, rompa la
        // asignación). Una sentencia por lote; todas dentro de la $transaction
        // arreglo → rollback íntegro ante cualquier fallo.
        // FECHAS: se pasan como texto plano 'yyyy-mm-dd' (partes UTC), sin objeto
        // Date ni instante → la DB guarda literalmente la fecha del Excel,
        // sin conversión por zona horaria.
        // ────────────────────────────────────────────────────────────────────
        const filasDp = dp.actualizadas.map((row) => ({
          dni: row.dni,
          nombre: row.payload.NOMBRE_AGENTE,
          segundoNombre: row.payload.SEGUNDO_NOMBRE_AGENTE,
          apellido: row.payload.APELLIDO_AGENTE,
          segundoApellido: row.payload.SEGUNDO_APELLIDO_AGENTE,
          // Fecha con formato plano 'yyyy-mm-dd' (partes UTC): nunca se convierte
          // por zona horaria ni depende de cómo SQL Server enlaza un Date.
          fechaNac: row.payload.FECHA_NACIMIENTO.slice(0, 10),
          secretaria: row.payload.SECRETARIA ?? null,
          programa: row.payload.PROGRAMA ?? null,
          cargo: row.payload.CARGO ?? null,
          sexo: row.payload.SEXO ?? null,
          estado: row.payload.ESTADO_ACTIVO,
          cuil: row.payload.CUIL ?? null,
          telefono: row.payload.NUMERO_TELEFONO ?? null,
          correo: row.payload.CORREO_ELECTRONICO ?? null,
          idRegimen: row.payload.ID_REGIMEN_JUBILATORIO ?? null,
        }))

        if (filasDp.length > 0) {
          for (const lote of chunk(filasDp, FILAS_SQL_DP)) {
            operaciones.push(
              prisma.$executeRaw(Prisma.sql`
                UPDATE dp
                SET
                  [NOMBRE_AGENTE] = v.nombre,
                  [SEGUNDO_NOMBRE_AGENTE] = v.segundoNombre,
                  [APELLIDO_AGENTE] = v.apellido,
                  [SEGUNDO_APELLIDO_AGENTE] = v.segundoApellido,
                  [FECHA_NACIMIENTO] = v.fechaNac,
                  [SECRETARIA] = v.secretaria,
                  [PROGRAMA] = v.programa,
                  [CARGO] = v.cargo,
                  [SEXO] = v.sexo,
                  [ESTADO_ACTIVO] = v.estado,
                  [CUIL] = v.cuil,
                  [NUMERO_TELEFONO] = v.telefono,
                  [CORREO_ELECTRONICO] = v.correo,
                  [ID_REGIMEN_JUBILATORIO] = v.idRegimen,
                  [FECHA_ULTIMA_MODIFICACION] = SYSUTCDATETIME(),
                  [USUARIO_ULTIMA_MODIFICACION] = ${session.userId}
                FROM [dbo].[COMUN_DATOS_PERSONALES_AGENTE_JUBILA] AS dp
                JOIN (
                  VALUES ${Prisma.join(
                    lote.map(
                      (f) => Prisma.sql`(
                        CAST(${f.dni} AS NVARCHAR(500)),
                        CAST(${f.nombre} AS NVARCHAR(500)),
                        CAST(${f.segundoNombre} AS NVARCHAR(500)),
                        CAST(${f.apellido} AS NVARCHAR(500)),
                        CAST(${f.segundoApellido} AS NVARCHAR(500)),
                        CAST(${f.fechaNac} AS DATE),
                        CAST(${f.secretaria} AS NVARCHAR(500)),
                        CAST(${f.programa} AS NVARCHAR(500)),
                        CAST(${f.cargo} AS NVARCHAR(500)),
                        CAST(${f.sexo} AS NVARCHAR(500)),
                        CAST(${f.estado} AS BIT),
                        CAST(${f.cuil} AS NVARCHAR(500)),
                        CAST(${f.telefono} AS NVARCHAR(500)),
                        CAST(${f.correo} AS NVARCHAR(500)),
                        CAST(${f.idRegimen} AS INTEGER)
                      )`,
                    ),
                    ',',
                  )}
                ) AS v(dni, nombre, segundoNombre, apellido, segundoApellido, fechaNac, secretaria, programa, cargo, sexo, estado, cuil, telefono, correo, idRegimen)
                  ON dp.[DNI_AGENTE] = v.dni
              `),
            )
          }
          dpActualizados = filasDp.length
        }

        // ────────────────────────────────────────────────────────────────────
        // PASO 3: Insertar nuevas fases en CARRERA_ADMINISTRATIVA
        // (batch: createMany)
        // ────────────────────────────────────────────────────────────────────
        if (ca.nuevas.length > 0) {
          const nuevasCa = ca.nuevas.map((row) => ({
            DOCUMENTO_EMPLEADO: row.dni,
            FECHA_ALTA: new Date(row.fechaAltaISO),
            FECHA_BAJA: row.fechaBajaISO ? new Date(row.fechaBajaISO) : null,
            CAUSA_BAJA: row.causaBaja,
            // FECHA_CREACION tiene DEFAULT NOW() en la DB
          }))
          // Un createMany por lote, dentro de la misma transacción (rollback íntegro).
          for (const lote of chunk(nuevasCa, FILAS_CREATE_CA)) {
            operaciones.push(prisma.cARRERA_ADMINISTRATIVA.createMany({ data: lote }))
          }
          caInsertadas = nuevasCa.length
        }

        // ────────────────────────────────────────────────────────────────────
        // PASO 4: Actualizar fases existentes en CARRERA_ADMINISTRATIVA
        // IDENTIFICAR SIEMPRE por ID_CARRERA (nunca solo por DNI)
        // NUNCA tocar FECHA_CREACION de fases existentes.
        // UPDATE MASIVO con CAST explícito (misma técnica que PASO 2).
        // FECHA_BAJA usa doble CAST vía NVARCHAR: Prisma enlaza los NULL como
        // INT y SQL Server no permite CAST(INT AS DATETIME2) (error 529).
        // ────────────────────────────────────────────────────────────────────
        const filasCa = ca.actualizadas.map((row) => ({
          id: row.idCarrera,
          // Igual tratamiento que FECHA_NACIMIENTO: string plano 'yyyy-mm-dd'.
          fechaBaja: row.payload.FECHA_BAJA ? row.payload.FECHA_BAJA.slice(0, 10) : null,
          causaBaja: row.payload.CAUSA_BAJA ?? null,
        }))

        if (filasCa.length > 0) {
          for (const lote of chunk(filasCa, FILAS_SQL_CA)) {
            operaciones.push(
              prisma.$executeRaw(Prisma.sql`
                UPDATE c
                SET
                  [FECHA_BAJA] = v.fechaBaja,
                  [CAUSA_BAJA] = v.causaBaja
                FROM [dbo].[COMUN_CARRERA_ADMINISTRATIVA] AS c
                JOIN (
                  VALUES ${Prisma.join(
                    lote.map(
                      (f) => Prisma.sql`(
                        CAST(${f.id} AS INTEGER),
                        CAST(CAST(${f.fechaBaja} AS NVARCHAR(30)) AS DATETIME2),
                        CAST(${f.causaBaja} AS NVARCHAR(500))
                      )`,
                    ),
                    ',',
                  )}
                ) AS v(id, fechaBaja, causaBaja)
                  ON c.[ID_CARRERA] = v.id
              `),
            )
          }
          caActualizadas = filasCa.length
        }
      // Timeout holgado: con cargas de decenas de miles de filas (p. ej.
      // 32K datos personales / 57K carrera) son cientos de sentencias en
      // lote dentro de UNA transacción; el default de 5s no alcanza y
      // abortaría con P2028 a mitad de carga (con rollback).
      // Nota: la forma de arreglo de $transaction solo tipa isolationLevel, pero
      // el runtime de Prisma acepta timeout/maxWait (necesarios para las cargas
      // masivas). El cast evita el error de tipos sin cambiar el comportamiento.
      await prisma.$transaction(operaciones, { timeout: 240_000, maxWait: 10_000 } as any)

    console.log(
      `[bulk-sync/commit] Transacción completada en ${((Date.now() - t0) / 1000).toFixed(1)}s — ` +
        `dp: ${dpInsertados} nuevas + ${dpActualizados} actualizadas | ca: ${caInsertadas} nuevas + ${caActualizadas} actualizadas`,
    )

    // ── Post-commit: recalcular y persistir derivados para TODOS ─────────────
    // Se ejecuta después de insertar las fases para que la antigüedad incluya
    // también las nuevas carreras de esta importación.
    faseActual = 'recalculo'
    await recalcularDerivadosDeTodosLosAgentes(session.userId)

    return NextResponse.json({
      ok: true,
      lastUpdated: nowStr(),
      datosPersonales: {
        insertados: dpInsertados,
        actualizados: dpActualizados,
        sinCambios: dpSinCambios,
        errores: dpErrores,
      },
      carreraAdministrativa: {
        insertadas: caInsertadas,
        actualizadas: caActualizadas,
        sinCambios: caSinCambios,
        errores: caErrores,
      },
    })
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err)
    const codigo =
      typeof err === 'object' && err !== null && 'code' in err
        ? String((err as { code?: unknown }).code ?? '')
        : ''
    const enTransaccion = faseActual === 'transaccion'
    // ¿Timeout de la transacción u otro error? Solo el timeout garantiza rollback real.
    const esTimeout = /P2028|P2020|timed?out|timeout|P2034/i.test(`${codigo} ${errMsg}`)
    console.error(
      `[bulk-sync/commit] Error en fase=${faseActual} tras ${((Date.now() - t0) / 1000).toFixed(1)}s — ` +
        `${codigo ? codigo + ' ' : ''}${errMsg}`,
    )

    const detalle = `${codigo ? codigo + ': ' : ''}${errMsg}`.slice(0, 300)
    const mensajeSegunFase = enTransaccion
      ? esTimeout
        ? 'La actualización tardó demasiado y se revirtieron todos los cambios. Por favor intentá nuevamente.'
        : 'Ocurrió un error durante la actualización y se revirtieron todos los cambios.'
      : 'Los cambios ya se guardaron en la base de datos, pero falló el recálculo de edades y antigüedades. No se revirtió nada; contactá al administrador con este detalle:'
    return NextResponse.json(
      {
        ok: false,
        error: `${mensajeSegunFase} [${detalle}]`,
        detalle,
      },
      { status: 500 },
    )
  } finally {
    isRunning = false
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Helpers: recalcular y persistir todos los campos derivados
// ─────────────────────────────────────────────────────────────────────────────

async function recalcularDerivadosDeTodosLosAgentes(usuarioId: number): Promise<void> {
  const t0 = Date.now()
  const agentes = await prisma.dATOS_PERSONALES_AGENTE_JUBILA.findMany({
    include: {
      REGIMEN_JUBILATORIO: true,
      CARRERA_ADMINISTRATIVA: { orderBy: { FECHA_ALTA: 'asc' } },
    },
  })
  console.log(
    `[bulk-sync/commit] Recalculo: ${agentes.length} agentes cargados en ${((Date.now() - t0) / 1000).toFixed(1)}s`,
  )

  // Consultas agrupadas en sentencias UPDATE ... FROM (VALUES ...) de
  // FILAS_SQL_RECALCULO filas: una sola conexión y pocas idas y vueltas a la DB.
  // Antes se armaba un prisma.update() por agente y se disparaban en tandas de
  // CONCURRENCIA_RECALCULO consultas en vuelo (32.000+ updates), lo que
  // saturaba el pool de conexiones. Ahora: lotes por presupuesto de parámetros
  // de SQL Server y ejecución secuencial (nunca más de 1 consulta en vuelo).
  const ahora = new Date()
  const filas: {
    id: number
    fechaEstimada: string | null
    edadEstimada: number | null
    antiguedadRecibo: string | null
    antiguedadLicencias: string | null
  }[] = []

  for (const agente of agentes) {
    const fechaNacimiento = new Date(agente.FECHA_NACIMIENTO)
    const fases: FaseCarrera[] = (agente.CARRERA_ADMINISTRATIVA ?? []).map((f) => ({
      FECHA_ALTA: f.FECHA_ALTA,
      FECHA_BAJA: f.FECHA_BAJA,
    }))

    const fechaEstimada = agente.REGIMEN_JUBILATORIO
      ? calcFechaEstimadaJubilacion(
          fechaNacimiento,
          agente.REGIMEN_JUBILATORIO.EDAD_REQUERIDA,
          agente.REGIMEN_JUBILATORIO.ANOS_APORTES_REQUERIDOS,
          fases,
        )
      : null
    const edadEstimada = fechaEstimada
      ? calcEdadEnFecha(fechaNacimiento, fechaEstimada)
      : null

    const antiguedadRecibo = calcAntiguedadRecibo(fases)
    const antiguedadLicencias = calcAntiguedadLicencias(fases, fechaEstimada)

    filas.push({
      id: agente.ID_DATOS_PERSONALES_AGENTE_JUBILA,
      // Fecha como texto 'yyyy-mm-dd' (partes UTC): la columna es DATE y así
      // no depende de la zona horaria de la sesión.
      fechaEstimada: fechaEstimada ? fechaEstimada.toISOString().slice(0, 10) : null,
      edadEstimada: edadEstimada ?? null,
      antiguedadRecibo: antiguedadRecibo ?? null,
      antiguedadLicencias: antiguedadLicencias ?? null,
    })
  }

  // Una sentencia por lote, secuenciales: nunca hay más de 1 consulta en vuelo.
  // fechaEstimada usa doble CAST vía NVARCHAR: Prisma enlaza los NULL como INT
  // y SQL Server no permite CAST(INT AS DATE) (error 529); int→nvarchar→date sí.
  const auditCtx = await getRequestAuditContext(usuarioId)

  for (const lote of chunk(filas, FILAS_SQL_RECALCULO)) {
    await prisma.$transaction(async (tx) => {
      await setAuditContext(tx, auditCtx)
      await tx.$executeRaw(Prisma.sql`
      UPDATE dp
      SET
        [FECHA_ESTIMADA_JUBILACIÓN_ORDINARIA] = v.fechaEstimada,
        [EDAD_ESTIMACION_JUBILACION] = v.edadEstimada,
        [ANTIGUEDAD_RECIBO_CALC] = v.antiguedadRecibo,
        [ANTIGUEDAD_LICENCIAS_CALC] = v.antiguedadLicencias,
        [FECHA_ULTIMA_MODIFICACION] = SYSUTCDATETIME(),
        [USUARIO_ULTIMA_MODIFICACION] = ${usuarioId}
      FROM [dbo].[COMUN_DATOS_PERSONALES_AGENTE_JUBILA] AS dp
      JOIN (
        VALUES ${Prisma.join(
          lote.map(
            (f) => Prisma.sql`(
              CAST(${f.id} AS INTEGER),
              CAST(CAST(${f.fechaEstimada} AS NVARCHAR(30)) AS DATE),
              CAST(${f.edadEstimada} AS INTEGER),
              CAST(${f.antiguedadRecibo} AS NVARCHAR(500)),
              CAST(${f.antiguedadLicencias} AS NVARCHAR(500))
            )`,
          ),
          ',',
        )}
      ) AS v(id, fechaEstimada, edadEstimada, antiguedadRecibo, antiguedadLicencias)
        ON dp.[ID_DATOS_PERSONALES_AGENTE_JUBILA] = v.id
      `)
    }, { timeout: 120_000, maxWait: 15_000 })
    const hechas = Math.min(filas.indexOf(lote[lote.length - 1]) + 1, filas.length)
    if (hechas % (FILAS_SQL_RECALCULO * 20) === 0 || hechas === filas.length) {
      console.log(
        `[bulk-sync/commit] Recalculo: ${hechas}/${filas.length} agentes en ${((Date.now() - t0) / 1000).toFixed(1)}s`,
      )
    }
  }

  console.log(
    `[bulk-sync/commit] Recalculo finalizado: ${filas.length} agentes en ${((Date.now() - t0) / 1000).toFixed(1)}s`,
  )
}
