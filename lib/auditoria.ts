import 'server-only'
import { headers } from 'next/headers'
import type { Prisma } from '@prisma/client'
import { prisma } from '@/lib/prisma'

/**
 * Contexto que los triggers de auditoría leen desde SESSION_CONTEXT:
 * - usuario_id: ID del usuario que realiza el cambio.
 * - sistema: 'JUBILA' o 'RETENCIONES'. Define a qué tabla de auditoría
 *   se envía el cambio de COMUN_DATOS_PERSONALES_AGENTE_JUBILA.
 * - ip / dispositivo_id: datos opcionales de origen.
 */
export interface AuditContext {
  usuarioId: number
  sistema: string
  ip: string | null
  dispositivoId: number | null
}

export const SISTEMA_JUBILA = 'JUBILA'

/** Obtiene la IP del request actual (si está disponible). */
export async function getRequestAuditContext(usuarioId: number): Promise<AuditContext> {
  let ip: string | null = null
  try {
    const h = await headers()
    const forwarded = h.get('x-forwarded-for')
    ip = forwarded?.split(',')[0]?.trim() || h.get('x-real-ip')?.trim() || null
  } catch {
    // headers() no está disponible fuera de una request (scripts, jobs).
  }
  return {
    usuarioId,
    sistema: SISTEMA_JUBILA,
    ip,
    dispositivoId: null,
  }
}

/**
 * Setea el contexto en la MISMA conexión/transacción que hará la escritura.
 * Es imprescindible que se ejecute dentro de la transacción: SESSION_CONTEXT
 * es por conexión y el pool de Prisma puede asignar otra conexión a la query.
 */
export async function setAuditContext(
  tx: Prisma.TransactionClient,
  ctx: AuditContext,
): Promise<void> {
  await tx.$executeRaw`EXEC sys.sp_set_session_context @key = N'usuario_id', @value = ${ctx.usuarioId}`
  await tx.$executeRaw`EXEC sys.sp_set_session_context @key = N'sistema', @value = ${ctx.sistema}`
  if (ctx.ip) {
    await tx.$executeRaw`EXEC sys.sp_set_session_context @key = N'ip', @value = ${ctx.ip}`
  }
  if (ctx.dispositivoId != null) {
    await tx.$executeRaw`EXEC sys.sp_set_session_context @key = N'dispositivo_id', @value = ${ctx.dispositivoId}`
  }
}

/**
 * Ejecuta una escritura dentro de una transacción con el contexto de auditoría
 * ya seteado. Todas las operaciones del callback deben usar `tx` (no `prisma`)
 * para que caigan en la misma conexión.
 */
export async function withAuditContext<T>(
  usuarioId: number,
  fn: (tx: Prisma.TransactionClient) => Promise<T>,
  options?: { timeout?: number; maxWait?: number },
): Promise<T> {
  const ctx = await getRequestAuditContext(usuarioId)
  return prisma.$transaction(
    async (tx) => {
      await setAuditContext(tx, ctx)
      return fn(tx)
    },
    {
      timeout: options?.timeout ?? 120_000,
      maxWait: options?.maxWait ?? 15_000,
    },
  )
}

export interface LecturaAudit {
  usuarioId: number
  usuarioNombre: string
  tabla: string
  registroId: string
  detalle?: unknown
  ip?: string | null
}

/**
 * Registra una consulta/lectura en JUBILA_AUDITORIA con OPERACION = 'R'.
 * SQL Server no tiene triggers de SELECT, por lo que la lectura se audita
 * desde la aplicación en los puntos de acceso relevantes (búsquedas,
 * apertura de fichas y descarga de archivos).
 */
export async function registrarLectura(input: LecturaAudit): Promise<void> {
  try {
    const ip = input.ip ?? (await getRequestAuditContext(input.usuarioId)).ip
    await prisma.jUBILA_AUDITORIA.create({
      data: {
        TABLA: input.tabla,
        REGISTRO_ID: input.registroId,
        OPERACION: 'R',
        ID_USUARIO: input.usuarioId,
        USUARIO: input.usuarioNombre,
        IP: ip,
        DATOS_DESPUES: input.detalle === undefined ? null : JSON.stringify(input.detalle),
      },
    })
  } catch (error) {
    // Una falla al auditar una lectura nunca debe romper la consulta.
    console.error(
      '[auditoria] No se pudo registrar la lectura:',
      error instanceof Error ? error.message : error,
    )
  }
}
