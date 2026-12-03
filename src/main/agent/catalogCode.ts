import { HttpError } from '../utils/httpClient'

/**
 * Código del catálogo con un core anterior a RQM-231.
 *
 * Desde RQM-231 el core asigna el código de materiales e ítems cuando el alta
 * no lo trae (`MAT-0001` / `IT-0001`), y el Desktop ya no manda uno. Pero el
 * Desktop se actualiza solo y puede quedar delante de un core que todavía exige
 * código: ese core responde 400 `VALIDATION_ERROR` «Code is required». Este
 * módulo reconoce esa respuesta para que cada camino reaccione:
 *
 * - `create_item` y `create_material` le devuelven al modelo la instrucción de
 *   pedir o proponer el código y volver a llamar (`CODE_REQUIRED_INSTRUCTION`).
 * - La carga de facturas reintenta una vez con el código generado de antes
 *   (`generateItemCode` en `documentIntakeTools.ts`).
 *
 * Con todos los cores en RQM-231 esto deja de dispararse y se puede borrar.
 */

/** Texto para el modelo cuando el core todavía exige código en el alta. */
export const CODE_REQUIRED_INSTRUCTION =
  'Este CERP todavia exige codigo para dar de alta materiales e items. ' +
  'Pedile el codigo a la persona, o propone uno siguiendo el formato de los codigos que ya usa la empresa ' +
  '(mira los que devuelve search_materials), confirmalo con ella y volve a llamar con code.'

/** ¿El core rechazó el alta porque falta el código (core anterior a RQM-231)? */
export function isCodeRequiredError(err: unknown): boolean {
  if (!(err instanceof HttpError) || err.status !== 400) return false
  const body = err.body as { error?: { message?: string } | string; message?: string } | undefined
  const message =
    typeof body?.error === 'string' ? body.error : (body?.error?.message ?? body?.message ?? err.message)
  return /code is required/i.test(String(message ?? ''))
}
