import { tool } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import { CompanyChangedError, HttpClient, HttpError, NoActiveCompanyError, SessionRevokedError } from '../utils/httpClient'
import { logger } from '../utils/logger'
import { waitForAnswer } from './askUserBridge'
import type { AskUserQuestionItem } from '../ipc/types'

/**
 * A QUÉ CAPÍTULOS SE APLICA UN IMPUESTO DEL PRESUPUESTO (parte C de
 * «Coeficiente K: impuestos por presupuesto o por capítulo»).
 *
 * El core solo tiene «reemplazar la lista entera» (`PUT /budgets/:id/taxes`).
 * Esta tool cambia UN impuesto: relee la lista, manda los demás sin `scope`
 * (así el core conserva el suyo) y el pedido con el alcance nuevo. El modelo no
 * puede perder un impuesto por olvidarlo.
 *
 * La confirmación es estructural, como en `budgetImportTools.ts`: la tarjeta la
 * arma este handler con los nombres que devuelve el core y solo «Aplicar» exacto
 * escribe. El agente corre con `bypassPermissions`: que el prompt mande
 * preguntar no es un freno.
 */

const APPLY_OPTION = 'Aplicar'
const CANCEL_OPTION = 'Cancelar'
const LOOSE_LABEL = 'partidas sin capítulo'

const Schema = z.object({
  budgetId: z.string().describe('ID del presupuesto'),
  taxId: z.string().describe('taxId del impuesto, de budgetTaxes en get_budget_details. Tiene que estar ya cargado en el presupuesto.'),
  scope: z.enum(['budget', 'chapters']).describe('"budget": a todo el presupuesto. "chapters": solo a los capitulos de chapterIds.'),
  chapterIds: z
    .array(z.string())
    .optional()
    .describe('Con scope "chapters": _id de TODOS los capitulos de PRIMER nivel que tienen que quedar marcados (type "chapter" sin parentItemId en get_budget_items). Los subcapitulos van incluidos.'),
  includeLooseItems: z.boolean().optional().describe('Con scope "chapters": true para aplicarlo tambien a las partidas que no estan en ningun capitulo. Por defecto false.'),
})

interface BudgetTaxDoc {
  taxId?: string | { _id?: string }
  name?: string
  rate?: number
  scope?: 'budget' | 'chapters'
  chapterIds?: string[]
  includeLooseItems?: boolean
}
interface BudgetDoc {
  name?: string
  budgetTaxes?: BudgetTaxDoc[]
}
interface BudgetItemDoc {
  _id: string
  type?: string
  name?: string
  hierarchyNumber?: string
  parentItemId?: string | null
}

const errorResult = (message: string) => ({ content: [{ type: 'text' as const, text: JSON.stringify({ error: message }) }], isError: true })
const textResult = (payload: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(payload) }] })

/** Las respuestas REST vienen como `{ success, data }` o el dato directo. */
function dataOf<T>(res: unknown): T {
  return (res && typeof res === 'object' && 'data' in res ? (res as { data: unknown }).data : res) as T
}
const taxIdOf = (tax: BudgetTaxDoc): string => String(typeof tax.taxId === 'object' ? tax.taxId?._id : tax.taxId)

function describeError(err: unknown): string {
  if (err instanceof CompanyChangedError || err instanceof NoActiveCompanyError || err instanceof SessionRevokedError) return err.message
  if (!(err instanceof HttpError)) return err instanceof Error ? err.message : String(err)
  const body = err.body as { error?: { message?: string } | string } | undefined
  return (typeof body?.error === 'string' ? body.error : body?.error?.message) ?? err.message
}

export function createBudgetTaxTools(httpClient: HttpClient, conversationId: string) {
  const setBudgetTaxScopeTool = tool(
    'set_budget_tax_scope',
    'Elige a que parte del presupuesto se aplica UN impuesto que ya tiene cargado (IVA, retencion): a todo o solo a algunos capitulos de primer nivel. ' +
      'Reemplaza el alcance de ese impuesto y no toca los demas, ni las tasas, ni los precios. Pide la confirmacion con su propia tarjeta: no la preguntes vos. ' +
      'Una llamada por impuesto. Para agregar o quitar impuestos, update_budget_taxes.',
    Schema.shape,
    async (args) => {
      const { budgetId, taxId, scope } = args
      const chapterIds = scope === 'chapters' ? [...new Set(args.chapterIds ?? [])] : []
      const includeLooseItems = scope === 'chapters' && args.includeLooseItems === true
      if (scope === 'budget' && (args.chapterIds?.length || args.includeLooseItems)) {
        return errorResult('Con scope "budget" el impuesto alcanza a todo: no mandes chapterIds ni includeLooseItems.')
      }
      if (scope === 'chapters' && !chapterIds.length && !includeLooseItems) {
        return errorResult('Indicá al menos un capítulo (o las partidas sin capítulo): sin nada marcado el impuesto daría 0.')
      }
      try {
        const budget = dataOf<BudgetDoc>(await httpClient.get(`/budgets/${budgetId}`))
        const items = dataOf<{ flat?: BudgetItemDoc[] }>(await httpClient.get(`/budgets/${budgetId}/items`))?.flat
        const taxes = budget?.budgetTaxes ?? []
        const tax = taxes.find((row) => taxIdOf(row) === taxId)
        if (!tax) return errorResult('Ese impuesto no está cargado en el presupuesto (budgetTaxes de get_budget_details). Primero agregalo con update_budget_taxes.')
        if (!Array.isArray(items)) return errorResult('No se pudieron leer los capítulos del presupuesto: no se cambió nada.')

        const top = new Map(items.filter((row) => row.type === 'chapter' && !row.parentItemId).map((row) => [String(row._id), row]))
        const invalid = chapterIds.filter((id) => !top.has(id))
        if (invalid.length) return errorResult(`Solo se pueden elegir capítulos de primer nivel de este presupuesto (los subcapítulos van incluidos). No válidos: ${invalid.join(', ')}`)

        const labels = (ids: string[], loose: boolean): string[] => [
          ...ids.filter((id) => top.has(id)).map((id) => [top.get(id)?.hierarchyNumber, top.get(id)?.name].filter(Boolean).join(' ')),
          ...(loose ? [LOOSE_LABEL] : []),
        ]
        const describe = (list: string[]): string => (list.length ? list.join(', ') : 'nada')
        const before = tax.scope === 'chapters' ? describe(labels((tax.chapterIds ?? []).map(String), tax.includeLooseItems === true)) : 'todo el presupuesto'
        const after = scope === 'chapters' ? describe(labels(chapterIds, includeLooseItems)) : 'todo el presupuesto'

        const title = 'Cambiar a qué se aplica un impuesto'
        const fields = [
          { label: 'Presupuesto', value: budget.name || 'Sin nombre' },
          { label: 'Impuesto', value: `${tax.name ?? 'Sin nombre'} (${String(tax.rate ?? 0).replace('.', ',')} %)` },
          { label: 'Hoy se aplica a', value: before },
          { label: 'Pasa a aplicarse a', value: after },
        ]
        const question: AskUserQuestionItem = {
          question: `${title} — ${fields.map((f) => `${f.label}: ${f.value}`).join(' · ')}. ¿Aplicar?`,
          header: 'Impuesto',
          multiSelect: false,
          options: [
            { label: APPLY_OPTION, description: 'Cambia el alcance del impuesto y recalcula los totales.' },
            { label: CANCEL_OPTION, description: 'No se cambia nada.' },
          ],
          card: { title, fields },
        }

        let answer: string
        try {
          const answers = await waitForAnswer(conversationId, { questions: [question] })
          const raw = answers[question.question] ?? Object.values(answers)[0]
          answer = (Array.isArray(raw) ? (raw[0] ?? '') : (raw ?? '')).trim()
        } catch (err) {
          return textResult({ aplicado: false, mensaje: `No se pudo pedir la confirmación (${err instanceof Error ? err.message : String(err)}). No se cambió nada.` })
        }
        if (answer !== APPLY_OPTION) {
          const otro = answer.startsWith('Otro:') ? answer.slice('Otro:'.length).trim() : ''
          return textResult({
            aplicado: false,
            mensaje: otro
              ? `El usuario no confirmó y respondió: "${otro}". No se cambió nada.`
              : 'El usuario canceló. No se cambió nada; no lo reintentes sin que lo pida.',
          })
        }

        // Se relee tras la espera: la tarjeta pudo estar abierta un rato y el PUT reemplaza la lista.
        const fresh = dataOf<BudgetDoc>(await httpClient.get(`/budgets/${budgetId}`))?.budgetTaxes ?? []
        const key = (row: BudgetTaxDoc | undefined): string =>
          JSON.stringify([row?.name, row?.rate, row?.scope ?? 'budget', (row?.chapterIds ?? []).map(String).sort(), row?.includeLooseItems === true])
        if (key(fresh.find((row) => taxIdOf(row) === taxId)) !== key(tax)) {
          return errorResult('El impuesto cambió en el presupuesto mientras se confirmaba: no se aplicó nada. Volvé a leerlo con get_budget_details.')
        }
        const seen = new Set<string>()
        const payload = fresh
          .map(taxIdOf)
          .filter((id) => !seen.has(id) && seen.add(id))
          .map((id) => (id === taxId ? { taxId: id, scope, chapterIds, includeLooseItems } : { taxId: id }))
        await httpClient.request('PUT', `/budgets/${budgetId}/taxes`, { taxes: payload })
        logger.info(`set_budget_tax_scope OK: budget ${budgetId}, ${scope}`)
        return textResult({ aplicado: true, impuesto: tax.name, antes: before, ahora: after, nota: 'Los importes nuevos están en budgetTaxes y finalTotals de get_budget_details.' })
      } catch (err) {
        logger.error(`set_budget_tax_scope FAILED: ${err instanceof Error ? err.message : String(err)}`)
        return errorResult(describeError(err))
      }
    },
    { annotations: { readOnlyHint: false, destructiveHint: false } },
  )
  return [setBudgetTaxScopeTool]
}
