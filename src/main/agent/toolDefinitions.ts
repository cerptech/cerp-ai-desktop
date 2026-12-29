import { z } from 'zod'

/**
 * CERP MCP Tool definitions.
 * Each tool maps to a CERP backend REST API endpoint.
 * Organized by module: READ tools + WRITE tools.
 */

export interface ToolDef {
  description: string
  schema: z.ZodType
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  endpoint: string
  /**
   * Renombra campos top-level del body antes de enviarlos al API (schema key → API key).
   * El API de CERP mezcla camelCase y snake_case según el endpoint; las tools exponen
   * SIEMPRE camelCase al modelo y este mapa absorbe la diferencia.
   */
  fieldMap?: Record<string, string>
  /**
   * Reforma los args del schema cuando la diferencia con el API NO es un simple
   * renombre (`fieldMap`): armar un array de objetos a partir de una lista de ids,
   * anidar un campo plano dentro de un subdocumento, etc.
   *
   * Corre ANTES de resolver los `:placeholders` de la URL, asi que puede devolver
   * (o conservar) las claves de ruta. Debe ser pura: devolver un objeto nuevo y no
   * mutar el que recibe.
   */
  transformArgs?: (args: Record<string, unknown>) => Record<string, unknown>
}

// ============================================================
// Limites de paginacion tolerantes.
//
// El SDK de MCP valida los args contra el schema ANTES de llamar al handler: con
// `.max(50)` en el schema, un `limit: 500` del modelo terminaba en «MCP error
// -32602: Too big: expected number to be <=50» y la tool no corria (SAXUM,
// 14-10-2026: search_materials). El tope se dice en la descripcion y se aplica
// recortando en `clampLimitArgs`, que corre en el handler. Lo usan estas
// `toolSchemas` y las `schedule_*` de scheduleTools.ts.
//
// OJO: el tope se asocia a la INSTANCIA que devuelve `limitParam`. No le encadenes
// `.describe()`/`.default()` (crean otra instancia y el recorte se pierde sin aviso):
// pasá la descripcion como segundo argumento. Y solo sirve en el primer nivel del
// `z.object` (clampLimitArgs no entra en objetos anidados).
// ============================================================
const LIMIT_MAX = new WeakMap<z.ZodType, number>()

export function limitParam(max: number, description?: string) {
  const schema = z
    .number()
    .optional()
    .describe(`${description ? `${description}. ` : ''}Maximo ${max}: si pedis mas se devuelven ${max}.`)
  LIMIT_MAX.set(schema, max)
  return schema
}

/**
 * Recorta los parametros de paginacion (`limitParam`) a su tope y a un minimo de 1.
 * Devuelve un objeto nuevo; los demas args quedan igual.
 */
export function clampLimitArgs(schema: z.ZodType, args: Record<string, unknown>): Record<string, unknown> {
  const shape = (schema as unknown as { shape?: Record<string, z.ZodType> }).shape
  if (!shape) return args
  let out: Record<string, unknown> | null = null
  for (const [key, field] of Object.entries(shape)) {
    const max = LIMIT_MAX.get(field)
    const value = args[key]
    if (max === undefined || typeof value !== 'number' || !Number.isFinite(value)) continue
    const clamped = Math.min(max, Math.max(1, Math.floor(value)))
    if (clamped !== value) {
      out = out ?? { ...args }
      out[key] = clamped
    }
  }
  return out ?? args
}

// ============================================================
// "PDF editables con IA" — catalogo de fieldIds de plantillas de documento.
// Mirror de cerp-server/src/constants/documentTemplateCatalog.ts (BUDGET_FIELDS).
// Mantener en sync a mano: agregar/quitar un campo del catalogo del backend
// requiere el mismo cambio aca para que el schema Zod de update_budget_pdf_settings
// acepte/valide los fieldIds correctos.
// ============================================================
const BUDGET_HEADER_FIELD_IDS = [
  'header.companyLogo',
  'header.companyName',
  'header.clientName',
  'header.clientAddress',
  'header.clientCity',
  'header.clientCountry',
  'header.budgetNumber',
  'header.budgetRevision',
  'header.issueDate',
  'header.expiryDate',
] as const

const BUDGET_LINE_FIELD_IDS = [
  'lines.num',
  'lines.desc',
  'lines.code',
  'lines.qty',
  'lines.unit',
  'lines.material',
  'lines.labor',
  'lines.equipment',
  'lines.subcontracted',
  'lines.overhead',
  'lines.total',
] as const

// ============================================================
// Partes de produccion y certificaciones.
// ============================================================
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/

/** Fecha de hoy en la zona del equipo, YYYY-MM-DD (toISOString daria la de UTC). */
function localToday(): string {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/**
 * Destinatario y periodo de una certificacion: los mismos campos para la vista
 * previa (`GET lines-preview`) y para crearla, asi el modelo llama a las dos igual.
 */
function certificationTargetShape() {
  return {
    constructionSiteId: z.string().describe('ID de la obra (get_construction_sites)'),
    recipientType: z
      .enum(['contact', 'general'])
      .describe('"contact" para certificar a un cliente, proveedor o subcontratista concreto; "general" para la certificacion de la obra sin destinatario'),
    recipientContactId: z
      .string()
      .optional()
      .describe('ID del contacto (search_contacts). OBLIGATORIO si recipientType es "contact"'),
    periodStartDate: z.string().regex(ISO_DATE_RE, 'Formato YYYY-MM-DD').describe('Primer dia del periodo, YYYY-MM-DD'),
    periodEndDate: z.string().regex(ISO_DATE_RE, 'Formato YYYY-MM-DD').describe('Ultimo dia del periodo (incluido), YYYY-MM-DD'),
    priceIndex: z.number().positive().optional().describe('Indice de revision de precios que multiplica los importes. Default 1 (sin revision).'),
  }
}

function assertCertificationRecipient(args: Record<string, unknown>): Record<string, unknown> {
  if (args.recipientType === 'contact' && !args.recipientContactId) {
    throw new Error('Falta recipientContactId: con recipientType "contact" hay que indicar el contacto (search_contacts).')
  }
  if (typeof args.periodStartDate === 'string' && typeof args.periodEndDate === 'string' && args.periodStartDate > args.periodEndDate) {
    throw new Error('El periodo no es valido: periodStartDate tiene que ser anterior o igual a periodEndDate.')
  }
  return args
}

export const toolSchemas: Record<string, ToolDef> = {
  // ============================================================
  // PROJECTS — Read & Write
  // ============================================================
  get_company_projects: {
    description: 'Lista los proyectos de construccion de la empresa con estado, fechas, costo y avance.',
    schema: z.object({
      status: z.enum(['budget', 'planning', 'execution', 'monitoring', 'closed']).optional(),
      limit: limitParam(50),
    }),
    method: 'GET',
    endpoint: '/projects',
  },
  get_project_details: {
    description: 'Detalle completo de un proyecto: tareas, costos planificados vs reales, fechas y avance.',
    schema: z.object({
      projectId: z.string().describe('ID del proyecto'),
      includeTasks: z.boolean().optional(),
    }),
    method: 'GET',
    endpoint: '/projects/:projectId',
  },
  create_project: {
    description: 'Crea un nuevo proyecto de construccion. SIEMPRE usar status "budget" para presupuestos/licitaciones. Un proyecto en status "budget" ES el presupuesto.',
    schema: z.object({
      name: z.string().describe('Nombre del proyecto'),
      description: z.string().optional(),
      status: z.enum(['budget', 'planning', 'execution', 'paused', 'completed', 'cancelled']).optional().describe('SIEMPRE usar "budget" para presupuestos/cotizaciones'),
      start_date: z.string().optional().describe('Fecha inicio ISO 8601'),
      end_date: z.string().optional().describe('Fecha fin ISO 8601'),
      projected_cost: z.number().optional(),
      projected_income: z.number().optional(),
      currency: z.string().optional().describe('ARS, EUR, USD'),
    }),
    method: 'POST',
    endpoint: '/projects',
  },
  update_project: {
    description: 'Actualiza un proyecto existente.',
    schema: z.object({
      projectId: z.string().describe('ID del proyecto'),
      name: z.string().optional(),
      description: z.string().optional(),
      status: z.enum(['budget', 'planning', 'execution', 'paused', 'completed', 'cancelled']).optional(),
      start_date: z.string().optional(),
      end_date: z.string().optional(),
      projected_cost: z.number().optional(),
      projected_income: z.number().optional(),
    }),
    method: 'PUT',
    endpoint: '/projects/:projectId',
  },

  // ============================================================
  // CONSTRUCTION SITES — Read & Write
  // ============================================================
  get_construction_sites: {
    description: 'Lista las obras (frentes de trabajo). Nombre, estado, ubicacion, presupuesto y centro de costes.',
    schema: z.object({
      // 'active'/'inactive' son lo que el modelo pide con naturalidad («las obras
      // activas»): antes el enum lo rechazaba con -32602 (SAXUM, 14-10-2026). Se
      // mandan como `activity`, que el core entiende (activa = ni completada ni
      // cancelada); un core sin ese filtro lo ignora y devuelve todas.
      status: z
        .enum(['planning', 'execution', 'paused', 'completed', 'cancelled', 'active', 'inactive'])
        .optional()
        .describe('Estado exacto, o "active" (ni completada ni cancelada) / "inactive".'),
      projectId: z.string().optional(),
      limit: limitParam(50),
    }),
    method: 'GET',
    endpoint: '/construction-sites',
    transformArgs: (args) => {
      if (args.status !== 'active' && args.status !== 'inactive') return args
      const { status, ...rest } = args
      return { ...rest, activity: status }
    },
  },
  get_site_cost_summary: {
    description: 'Resumen de costos de todas las obras de un proyecto.',
    schema: z.object({
      projectId: z.string().describe('ID del proyecto'),
    }),
    method: 'GET',
    endpoint: '/construction-sites/project/:projectId/cost-summary',
  },
  create_construction_site: {
    description: 'Crea una nueva obra (frente de trabajo) dentro de un proyecto.',
    schema: z.object({
      name: z.string().describe('Nombre de la obra'),
      projectId: z.string().describe('ID del proyecto'),
      description: z.string().optional(),
      location: z.string().optional(),
      status: z.enum(['planning', 'execution', 'paused', 'completed', 'cancelled']).optional(),
    }),
    method: 'POST',
    endpoint: '/construction-sites',
  },
  update_construction_site: {
    description: 'Actualiza una obra existente.',
    schema: z.object({
      siteId: z.string().describe('ID de la obra'),
      name: z.string().optional(),
      description: z.string().optional(),
      location: z.string().optional(),
      status: z.enum(['planning', 'execution', 'paused', 'completed', 'cancelled']).optional(),
    }),
    method: 'PUT',
    endpoint: '/construction-sites/:siteId',
  },

  // ============================================================
  // CONSTRUCTION ORDERS — Read & Write
  // ============================================================
  get_construction_orders: {
    description: 'Lista ordenes de construccion con estado, obra, cantidad, costes y proveedor.',
    schema: z.object({
      status: z.enum(['planning', 'pending', 'execution', 'paused', 'completed', 'cancelled']).optional(),
      constructionSiteId: z.string().optional(),
      limit: limitParam(50),
    }),
    method: 'GET',
    endpoint: '/construction-orders',
  },
  get_construction_order_details: {
    description: 'Detalle de una orden: materiales, recursos, centro de costos y avance.',
    schema: z.object({
      orderId: z.string().describe('ID de la orden'),
    }),
    method: 'GET',
    endpoint: '/construction-orders/:orderId',
  },
  create_construction_order: {
    description:
      'Crea una nueva orden de construccion dentro de una obra. ' +
      'Si responde ITEM_REQUIRED, esa obra se gestiona por partidas y una orden no se crea suelta: no reintentar; explicarle al usuario que la partida se agrega en CERP, desde la obra.',
    schema: z.object({
      name: z.string().describe('Nombre de la orden'),
      constructionSiteId: z.string().describe('ID de la obra'),
      description: z.string().optional(),
      unit: z.string().optional().describe('Unidad de medida'),
      plannedQuantity: z.number().optional(),
      status: z.enum(['planning', 'pending', 'execution', 'paused', 'completed', 'cancelled']).optional(),
    }),
    method: 'POST',
    endpoint: '/construction-orders',
  },
  update_construction_order: {
    description:
      'Actualiza una orden de construccion. ' +
      'En una obra que se gestiona por partidas no sirve para cambiar cantidades ni para cancelar o reabrir la orden: lo contratado cambia en CERP con una orden de cambio y lo ejecutado sale de los partes de produccion confirmados. ' +
      'Si responde SCOPE_LOCKED_BY_CONTRACT, es ese caso: no reintentar y explicarle al usuario que el cambio se hace en CERP, desde la obra.',
    schema: z.object({
      orderId: z.string().describe('ID de la orden'),
      name: z.string().optional(),
      description: z.string().optional(),
      status: z.enum(['planning', 'pending', 'execution', 'paused', 'completed', 'cancelled']).optional(),
      plannedQuantity: z.number().optional(),
      executedQuantity: z.number().optional(),
    }),
    method: 'PUT',
    endpoint: '/construction-orders/:orderId',
  },

  // ============================================================
  // PURCHASE ORDERS — Read & Write
  // ============================================================
  get_purchase_orders: {
    description: 'Lista ordenes de compra con numero, proveedor, estado, monto y fecha de entrega. Por defecto el backend devuelve solo 10: mandar limit para ver mas.',
    schema: z.object({
      status: z.enum(['draft', 'pending', 'approved', 'ordered', 'received', 'partial_received', 'cancelled']).optional(),
      supplierId: z.string().optional().describe('Filtrar por proveedor (ID de contacto)'),
      constructionSiteId: z.string().optional().describe('Filtrar por obra'),
      limit: limitParam(50, 'Cuantas devolver (default 10 del backend)'),
    }),
    method: 'GET',
    endpoint: '/purchases',
  },
  get_purchase_order_details: {
    description: 'Detalle de una orden de compra: items, proveedores, montos y recepcion.',
    schema: z.object({
      purchaseOrderId: z.string().describe('ID de la orden de compra'),
    }),
    method: 'GET',
    endpoint: '/purchases/:purchaseOrderId',
  },
  create_purchase_order: {
    description:
      'Crea una orden de compra a uno o varios proveedores. Antes de llamarla hay que resolver los IDs: la obra con get_construction_sites, ' +
      'el proveedor con search_contacts (o create_contact si no existe) y CADA articulo con search_materials (o create_material si no existe). Nunca inventar un ID. ' +
      'IMPUESTOS: si una linea no trae taxRate el backend le aplica 21% de IVA. Para una orden a base imponible (sin impuesto) hay que mandar taxRate: 0 en TODAS las lineas. ' +
      'ESTADO: sin el permiso de aprobar compras la orden nace en "draft" aunque se pida otro estado — es correcto (pedir una compra no es autorizarla); hay que contarle al usuario en que estado quedo. ' +
      'ALMACEN: warehouseId solo hace falta para aprobar u ordenar material fisico; una orden 100% subcontratada (articulos con subcontractMode "full") no lo necesita.',
    schema: z.object({
      supplierIds: z.array(z.string()).min(1).describe(
        'IDs de los proveedores (contactos). Normalmente uno. Con varios la orden queda como comparativa y hay que elegir el adjudicado al aprobarla. OBLIGATORIO: el backend rechaza una orden sin proveedor.',
      ),
      items: z.array(z.object({
        itemId: z.string().describe('ID del articulo del catalogo de la empresa (search_materials / create_material)'),
        orderQuantity: z.number().positive().describe('Cantidad pedida'),
        unitCost: z.number().min(0).describe('Precio unitario SIN impuestos'),
        taxRate: z.number().int().min(0).max(100).optional().describe('IVA/IGIC de la linea en porcentaje entero (ej: 21). SI SE OMITE EL BACKEND APLICA 21. Para base imponible mandar 0.'),
        constructionSiteId: z.string().optional().describe('Obra a la que se imputa ESTA linea (solo para ordenes multi-obra; si no, usar el de cabecera)'),
        warehouseId: z.string().optional().describe('Almacen donde entra ESTA linea (solo para ordenes multi-obra)'),
      })).min(1).describe('Lineas de la orden. OBLIGATORIO: el backend rechaza una orden sin lineas.'),
      constructionSiteId: z.string().optional().describe('ID de la obra a la que se imputa la compra. Sin obra el costo no llega al cashflow de ningun proyecto.'),
      warehouseId: z.string().optional().describe('ID del almacen que recibe el material. Necesario para aprobar u ordenar, salvo que TODO sea subcontratado.'),
      expectedDeliveryDate: z.string().optional().describe('Fecha de entrega prevista (ISO 8601)'),
      paymentMethod: z.string().optional().describe('Forma de pago acordada'),
      notes: z.string().optional().describe('Nota para el hilo de la orden (referencia al presupuesto del proveedor, condiciones, etc.)'),
      status: z.enum(['draft', 'pending', 'approved', 'ordered']).optional().describe('Estado inicial (default "draft"). Se ignora si el usuario no puede aprobar compras.'),
      chosenSupplierId: z.string().optional().describe('Proveedor adjudicado. Obligatorio si hay mas de un proveedor Y la orden nace en approved/ordered.'),
      currency: z.string().optional().describe('Moneda del documento (ej: EUR). Por defecto la moneda base de la empresa; el tipo de cambio queda congelado al crearla.'),
    }),
    method: 'POST',
    endpoint: '/purchases',
    // El schema pide IDs planos (lo que el modelo puede resolver con search_contacts);
    // el modelo de datos guarda `suppliers: [{supplierId, priority}]` y rechaza la orden
    // si ese array llega vacio. El orden en que el modelo los nombra es la prioridad:
    // el primero es el principal.
    transformArgs: (args) => {
      const { supplierIds, ...rest } = args as { supplierIds?: string[] }
      return {
        ...rest,
        suppliers: (supplierIds ?? []).map((supplierId, i) => ({ supplierId, priority: i + 1 })),
      }
    },
  },
  update_purchase_status: {
    description:
      'Mueve una orden de compra por su ciclo de vida. Transiciones validas: draft -> pending/approved/cancelled, pending -> approved/cancelled, ' +
      'approved -> ordered/cancelled, ordered -> cancelled. "cancelled" es final. ' +
      'Aprobar exige permiso propio y quien creo la orden no puede aprobarla. IMPORTANTE: al pasar a "ordered" el costo se sincroniza al cashflow del proyecto. ' +
      'La RECEPCION de la mercaderia NO es un estado de la orden: se registra en el almacen (Recepciones) y no se hace con esta tool. ' +
      'Para cargar la factura de una compra, usar create_supplier_invoice_from_document — una orden de compra NO es una factura.',
    schema: z.object({
      purchaseOrderId: z.string().describe('ID de la orden'),
      // Sin 'received' / 'partial_received' a proposito. En la web la recepcion va por
      // el almacen (WarehouseReceiptService) y NUNCA toca el estado de la orden; marcar
      // el estado a mano no registra stock y deja la orden en un estado en el que la
      // web oculta "Crear factura de proveedor" (paso con un cliente, OC-0007).
      status: z.enum(['draft', 'pending', 'approved', 'ordered', 'cancelled']),
      chosenSupplierId: z.string().optional().describe('Proveedor adjudicado. Obligatorio al aprobar una orden con mas de un proveedor.'),
    }),
    method: 'PATCH',
    endpoint: '/purchases/:purchaseOrderId/status',
  },

  // ============================================================
  // BUDGETS — Read & Write
  // ============================================================
  get_budgets: {
    description:
      'Lista los proyectos de la empresa que tienen presupuesto (cualquier estado: borrador, enviado o vigente), el mismo listado que la pantalla Presupuestos. ' +
      'Devuelve el projectId (_id) de cada uno y en `budgetSummary` el presupuesto actual: status (draft=borrador, sent=enviado, approved=vigente), ' +
      'headline.netToCollect = VENTA (Presupuesto total, con impuestos y retenciones), headline.directCosts = COSTE directo (null si el usuario no puede ver márgenes), ' +
      'itemCount = partidas (0 = presupuesto vacío). Informá venta y coste también de los borradores. ' +
      'Para obtener el Budget document ID (necesario para items/chapters), usar get_budget_by_project(projectId) con el projectId devuelto aqui.',
    schema: z.object({
      budgetStatus: z.enum(['draft', 'sent', 'approved']).optional().describe('Filtrar por estado del presupuesto: draft (borrador), sent (enviado), approved (vigente)'),
      status: z.enum(['budget', 'planning', 'execution', 'monitoring', 'closed']).optional().describe('Filtrar por estado del PROYECTO (no del presupuesto). Normalmente no hace falta'),
      limit: limitParam(50),
    }),
    method: 'GET',
    endpoint: '/projects',
    // RQM-243: `withBudget` lista por presupuesto vivo (no por estado del
    // proyecto) y `budgetSummary` trae venta y coste calculados desde las
    // partidas, también en borrador — el centro de coste del proyecto solo
    // existe desde la aprobación.
    transformArgs: (args) => ({ ...args, withBudget: 'true', budgetSummary: 'true' }),
  },
  get_budget_by_project: {
    description: 'Obtiene el presupuesto (Budget document) de un proyecto dado su projectId. USAR SIEMPRE para obtener el budgetId real despues de encontrar el proyecto con get_budgets o get_company_projects. Devuelve el Budget con su _id, name, status, capitulos y totales. El _id de la respuesta es el budgetId que se usa en get_budget_items, update_budget_item, add_budget_chapter, etc.',
    schema: z.object({
      projectId: z.string().describe('ID del proyecto (obtenido de get_budgets o get_company_projects)'),
    }),
    method: 'GET',
    endpoint: '/budgets/project/:projectId',
  },
  get_budget_details: {
    description: 'Detalle de un presupuesto con items y capitulos.',
    schema: z.object({
      budgetId: z.string().describe('ID del presupuesto'),
    }),
    method: 'GET',
    endpoint: '/budgets/:budgetId',
  },
  get_budget_items: {
    description: 'Obtiene los items/partidas de un presupuesto.',
    schema: z.object({
      budgetId: z.string().describe('ID del presupuesto'),
    }),
    method: 'GET',
    endpoint: '/budgets/:budgetId/items',
  },
  // ------------------------------------------------------------
  // PDF editables con IA: reemplaza la vieja config GLOBAL de
  // ModuleSettings.budget.pdfFields (PUT /module-settings/budget fue
  // ELIMINADO del backend). Ahora cada empresa puede tener HASTA 3
  // PLANTILLAS de documento por docType (hoy solo 'BUDGET'), una marcada
  // como predeterminada (isDefault). Catalogo completo de campos en
  // cerp-server/src/constants/documentTemplateCatalog.ts.
  // ------------------------------------------------------------
  get_budget_pdf_settings: {
    description: 'Lista las plantillas de PDF de presupuestos de la empresa (hasta 3, docType BUDGET). Cada plantilla trae su config COMPLETA: header (10 campos: logo empresa, nombre empresa, nombre/direccion/localidad/pais del cliente, numero/revision/fecha emision/fecha validez del presupuesto), lines (11 columnas de la tabla de partidas), sections (1 campo: Coeficiente K - Costos Indirectos) y footer (texto libre con {{variables}}). Cada plantilla tiene isDefault (la que se usa para generar/imprimir PDFs si no se elige otra explicitamente) e isSystem (plantilla de fabrica: solo se le puede cambiar isDefault, todo lo demas es de solo lectura). Llamar SIEMPRE antes de update_budget_pdf_settings para: (1) obtener el templateId de la plantilla a editar (normalmente la que tiene isDefault:true), (2) revisar si esa plantilla es isSystem — si lo es, avisar al usuario ANTES de intentar editarla (ver la description de update_budget_pdf_settings), (3) usar su config actual como base, porque el PUT reemplaza cada grupo (header/lines/sections/footer) por completo, sin merge parcial.',
    schema: z.object({}),
    method: 'GET',
    endpoint: '/document-templates?docType=BUDGET',
  },
  update_budget_pdf_settings: {
    description: 'Edita UNA plantilla puntual de PDF de presupuestos (columnas visibles/orden de la tabla, campos de cabecera visibles/orden, seccion de Coeficiente K, texto de pie de pagina) o la marca como predeterminada de la empresa. YA NO es una config global unica: hay hasta 3 plantillas por empresa (docType BUDGET) y esta tool opera sobre UNA via su templateId (obtenido de get_budget_pdf_settings). REGLA CRITICA — el backend REEMPLAZA cada grupo enviado por completo, no hace merge: si se manda "config", hay que incluir los 4 grupos completos (header con sus 10 fieldIds, lines con sus 11, sections con su 1, y footer) — omitir un grupo o mandar solo algunos fieldIds de un grupo hace que el PUT falle o borre el resto de esa lista. Flujo correcto: leer la config actual completa con get_budget_pdf_settings, modificar SOLO la entrada (visible y/o order) del campo pedido, y reenviar TODO el resto identico. Campos mandatory (header.clientName, header.budgetNumber, header.issueDate, lines.desc, lines.total) no se pueden ocultar (visible:false) — el backend lo rechaza. Maximo 7 columnas de "lines" con visible:true simultaneamente. BLOQUEO DE PLANTILLA DE SISTEMA: si la plantilla es isSystem:true (caso comun: la default de una empresa que nunca personalizo nada), esta tool SOLO puede cambiar isDefault — cualquier otro campo (name, config) es rechazado por el backend con code SYSTEM_TEMPLATE_LOCKED. CERP-IA hoy NO puede duplicar plantillas: si el usuario pide personalizar el PDF y la plantilla default es isSystem, explicale que debe duplicarla primero desde la app web (Ajustes > Presupuestos > Plantillas de PDF), marcar la copia como predeterminada, y volver a pedir el cambio desde ahi — no intentes el PUT igual, va a fallar. Requiere permiso de edicion de ajustes (settings:edit + feature edit_pdf_templates).',
    schema: z.object({
      templateId: z.string().describe('ID de la plantilla a editar (obtenido de get_budget_pdf_settings; normalmente la que tiene isDefault:true)'),
      name: z.string().optional().describe('Nuevo nombre de la plantilla, para renombrarla. Rechazado por el backend si la plantilla es isSystem.'),
      isDefault: z.boolean().optional().describe('Marca esta plantilla como la predeterminada de la empresa para BUDGET (desmarca automaticamente la anterior default). Es el UNICO campo modificable en una plantilla isSystem.'),
      config: z.object({
        header: z.array(z.object({
          fieldId: z.enum(BUDGET_HEADER_FIELD_IDS).describe('ID del campo de cabecera del catalogo'),
          visible: z.boolean().describe('Mostrar u ocultar el campo. header.clientName, header.budgetNumber y header.issueDate son obligatorios: no se pueden poner en false.'),
          order: z.number().int().min(0).describe('Posicion del campo dentro de su columna (Datos del Cliente o Datos del Presupuesto)'),
        })).optional().describe('Los 10 fieldIds de header del catalogo, TODOS, no solo el que cambia. Requerido si se manda "config".'),
        lines: z.array(z.object({
          fieldId: z.enum(BUDGET_LINE_FIELD_IDS).describe('ID de columna de la tabla de partidas del catalogo'),
          visible: z.boolean().describe('Mostrar u ocultar la columna. lines.desc y lines.total son obligatorias: no se pueden poner en false.'),
          order: z.number().int().min(0).describe('Posicion de la columna en la tabla, de izquierda a derecha'),
        })).optional().describe('Los 11 fieldIds de lines del catalogo (#, Descripcion, Codigo, Cantidad, Unidad, Material, Mano de Obra, Equipos, Subcontratado, Gastos generales, Total), TODOS, no solo el que cambia. Maximo 7 con visible:true. Requerido si se manda "config".'),
        sections: z.array(z.object({
          fieldId: z.literal('section.indirectCosts').describe('Unica seccion configurable hoy'),
          visible: z.boolean().describe('Mostrar/ocultar la seccion completa de Coeficiente K - Costos Indirectos (tambien oculta las filas relacionadas dentro del Resumen del presupuesto)'),
          order: z.number().int().min(0),
        })).optional().describe('Array de 1 elemento (section.indirectCosts). Requerido si se manda "config".'),
        footer: z.object({
          text: z.string().max(2000).describe('Texto libre del pie de pagina. Variables permitidas: {{company.name}}, {{company.taxId}}, {{company.address}}, {{company.phone}}, {{company.email}}, {{budget.number}}, {{budget.issueDate}}, {{budget.expiryDate}}, {{client.name}}. Cualquier otra variable es rechazada por el backend.'),
        }).optional().describe('Texto completo del pie de pagina (reemplaza el anterior). Requerido si se manda "config".'),
      }).optional().describe('Config a reemplazar, COMPLETA: si se envia este campo, header/lines/sections/footer deben venir los 4 juntos y cada array con TODOS sus fieldIds del catalogo (no un subconjunto). Omitir "config" entero si solo se quiere cambiar name o isDefault.'),
    }),
    method: 'PUT',
    endpoint: '/document-templates/:templateId',
  },
  create_budget: {
    description: 'Crea un nuevo presupuesto de construccion para un proyecto.',
    schema: z.object({
      name: z.string().describe('Nombre del presupuesto'),
      projectId: z.string().describe('ID del proyecto'),
      description: z.string().optional(),
    }),
    method: 'POST',
    endpoint: '/budgets',
  },
  add_budget_chapter: {
    description: 'Agrega un capitulo (rubro) o SUBCAPITULO (sub-rubro) al presupuesto. Para crear un sub-rubro, pasar parentItemId con el ID del capitulo padre — la jerarquia se anida sin limite de niveles (1, 1.1, 1.1.1...). Para guardar la descripcion del capitulo, siempre llamar a update_budget_item despues con el ID devuelto.',
    schema: z.object({
      budgetId: z.string().describe('ID del presupuesto'),
      name: z.string().describe('Nombre del capitulo'),
      parentItemId: z.string().optional().describe('ID del capitulo padre bajo el cual anidar este capitulo, para crear un SUBCAPITULO (sub-rubro). El padre debe ser un chapter, no un item hoja. Omitir para crear un capitulo raiz del presupuesto.'),
      startDate: z.string().optional().describe('Fecha de inicio planificada del capitulo en formato ISO (YYYY-MM-DD). Opcional.'),
      endDate: z.string().optional().describe('Fecha de fin planificada del capitulo en formato ISO (YYYY-MM-DD). Opcional.'),
    }),
    method: 'POST',
    endpoint: '/budgets/:budgetId/chapters',
  },
  update_budget_item: {
    description: 'Actualiza campos de un item o chapter de presupuesto ya creado. Usar principalmente para agregar o editar la descripcion de un rubro (chapter) despues de crearlo, ya que el POST de creacion no acepta description. Tambien sirve para renombrar o cambiar cantidad. Es la UNICA forma de cargar el CRONOGRAMA de un presupuesto todavia NO aprobado: poner startDate/endDate en cada chapter; al aprobar, CERP crea una tarea por chapter con esas fechas.',
    schema: z.object({
      budgetId: z.string().describe('ID del presupuesto'),
      itemId: z.string().describe('ID del item o chapter a actualizar (obtenido de la respuesta de add_budget_chapter o add_budget_items_batch)'),
      description: z.string().optional().describe('Descripcion libre del rubro. Aparece impresa en el PDF bajo el nombre del capitulo. Solo se renderiza en chapters (no en items hoja). Pasar string vacio "" para borrar.'),
      name: z.string().optional().describe('Nuevo nombre del item/chapter (para renombrar)'),
      quantity: z.number().optional().describe('Nueva cantidad'),
      overheadOverride: z.number().optional().describe('Override % gastos generales'),
      startDate: z.string().optional().describe('Solo chapters: fecha de inicio planificada (ISO 8601, ej "2026-09-21"). La hereda la tarea que se crea al aprobar el presupuesto. Pasar "" para borrarla.'),
      endDate: z.string().optional().describe('Solo chapters: fecha de fin planificada (ISO 8601). La hereda la tarea que se crea al aprobar el presupuesto. Pasar "" para borrarla.'),
    }),
    method: 'PUT',
    endpoint: '/budgets/:budgetId/items/:itemId',
  },
  delete_budget_item: {
    description: 'Elimina un item o capitulo del presupuesto (borrado logico) JUNTO CON TODOS SUS DESCENDIENTES (subcapitulos e items hijos). Recalcula automaticamente la numeracion jerarquica y los totales del presupuesto. IRREVERSIBLE desde la IA: confirmar SIEMPRE con el usuario antes, indicando cuantos items se van a borrar.',
    schema: z.object({
      budgetId: z.string().describe('ID del presupuesto'),
      itemId: z.string().describe('ID del item o capitulo a eliminar (con sus descendientes)'),
    }),
    method: 'DELETE',
    endpoint: '/budgets/:budgetId/items/:itemId',
  },
  reorder_budget_items: {
    description: 'Reordena los items/capitulos hijos de un mismo padre dentro del presupuesto. Sirve para mover un item de posicion dentro de su capitulo o reordenar capitulos. IMPORTANTE: solo reordena hermanos bajo el MISMO padre — enviar la lista COMPLETA de IDs de los hijos de ese padre en el orden final deseado. Para mover un item a OTRO capitulo, usar delete_budget_item + add_budget_item en el capitulo destino.',
    schema: z.object({
      budgetId: z.string().describe('ID del presupuesto'),
      parentItemId: z.string().optional().describe('ID del capitulo padre cuyos hijos se reordenan. Omitir para reordenar los capitulos raiz del presupuesto'),
      orderedItemIds: z.array(z.string()).min(1).describe('TODOS los IDs de los hijos directos de ese padre, en el orden final deseado'),
    }),
    method: 'PUT',
    endpoint: '/budgets/:budgetId/items/reorder',
  },
  replace_budget_item_product: {
    description: 'Reemplaza el producto/APU de un item de presupuesto existente por uno NUEVO con composicion completa (materiales + recursos). Usar cuando hay que corregir o completar el desglose (BOM) de un item ya cargado — por ejemplo agregar materiales que faltaron — ya que update_budget_item NO permite editar la composicion. Crea un producto nuevo en el catalogo (el code debe ser unico), lo vincula al item y recalcula costos y totales. Los materiales y recursos referenciados deben existir en el catalogo (usar search_materials / search_resources / create_material antes).',
    schema: z.object({
      budgetId: z.string().describe('ID del presupuesto'),
      itemId: z.string().describe('ID del item de presupuesto cuyo producto se reemplaza (debe ser un item hoja con producto vinculado, no un capitulo)'),
      name: z.string().describe('Nombre del nuevo producto/APU'),
      code: z.string().describe('Codigo UNICO del nuevo producto (ej: "PART-7.1.8-V2"). Si el original era MAT-0042, usar un sufijo tipo MAT-0042-B'),
      unit: z.string().describe('Unidad de medida (m2, m3, u, gl, etc.)'),
      description: z.string().optional().describe('Descripcion del producto. Si se omite se conserva la del producto original'),
      classification: z.string().optional().describe('ID classification product_type. Si se omite se conserva la del original'),
      materialsRequired: z.array(z.object({
        material_id: z.string().describe('ID del material existente en el catalogo'),
        quantity_needed: z.number().describe('Cantidad del material por 1 unidad del item'),
        unitCost: z.number().optional().describe('Costo unitario especifico para esta receta. Si se omite se usa el defaultCost del material'),
      })).optional().describe('BOM de materiales del nuevo producto'),
      resourcesRequired: z.array(z.object({
        resourceId: z.string().describe('ID del recurso existente (mano de obra o maquinaria)'),
        resourceName: z.string().optional().describe('Nombre del recurso (informativo)'),
        quantity: z.number().describe('Unidades del recurso en paralelo. DEFAULT 1 — NUNCA poner aca las horas'),
        hoursPerUnit: z.number().optional().describe('Horas (o dias si costRateType="daily") planificadas por 1 unidad del item'),
        costRate: z.number().optional().describe('Tarifa del recurso'),
        costRateType: z.enum(['hourly', 'daily', 'fixed', 'unit', 'm2', 'm3']).optional(),
        estimatedCost: z.number().describe('Costo del recurso en este APU: hoursPerUnit x costRate. OBLIGATORIO, el backend no lo calcula'),
      })).optional().describe('BOM de recursos del nuevo producto'),
    }),
    method: 'POST',
    endpoint: '/budgets/:budgetId/items/:itemId/replace-product',
    fieldMap: { materialsRequired: 'materials_required', resourcesRequired: 'resources_required' },
  },
  add_budget_item: {
    description: 'Agrega un item/partida al presupuesto. REQUIERE un productId del catalogo de materiales de la empresa. Primero busca el producto con search_materials, y si no existe, crealo con create_material.',
    schema: z.object({
      budgetId: z.string().describe('ID del presupuesto'),
      productId: z.string().describe('ID del producto/material del catalogo (OBLIGATORIO). Usar search_materials para encontrarlo o create_material para crearlo'),
      quantity: z.number().describe('Cantidad'),
      parentItemId: z.string().optional().describe('ID del capitulo padre donde insertar el item'),
      overheadOverride: z.number().optional().describe('Override del porcentaje de gastos generales'),
    }),
    method: 'POST',
    endpoint: '/budgets/:budgetId/items',
  },
  add_budget_items_batch: {
    description: 'Agrega MULTIPLES items/partidas al presupuesto en UNA sola llamada. MUCHO mas eficiente que add_budget_item individual. Puede crear productos nuevos y agregarlos al presupuesto en un solo paso. USAR SIEMPRE en vez de add_budget_item cuando hay mas de 3 items. Para items compuestos (APU - Analisis de Precio Unitario) SIEMPRE enviar materialsRequired y/o resourcesRequired con el desglose real; NO enviar solo costBreakdown agregado, el backend recalcula el costo desde el BOM si este existe.',
    schema: z.object({
      budgetId: z.string().describe('ID del presupuesto'),
      items: z.array(z.object({
        productId: z.string().optional().describe('ID del producto existente (si ya existe en catalogo)'),
        quantity: z.number().describe('Cantidad'),
        parentItemId: z.string().describe('ID del capitulo padre'),
        overheadOverride: z.number().optional().describe('Override % gastos generales'),
        newProduct: z.object({
          name: z.string().describe('Nombre del material o partida'),
          code: z.string().optional().describe('Codigo unico (ej: "EXC-ZANJAS-001"). OPCIONAL: si no se envia, el backend genera uno con prefijo MAT- y numero correlativo.'),
          unit: z.string().optional().describe('Unidad (m2, m3, kg, u, gl)'),
          description: z.string().optional(),
          classification: z.string().optional().describe('ID classification product_type'),
          defaultCost: z.number().optional().describe('Costo unitario directo. Ignorado si se envia materialsRequired/resourcesRequired (el backend recalcula desde el BOM).'),
          subcontractMode: z.enum(['none', 'labor_only', 'full']).optional().describe(
            'Tipo de partida (default "none"). "full": 100% subcontratada — REQUIERE costoUnitario, NO lleva materialsRequired/resourcesRequired y su costo va entero al rubro Subcontratado. ' +
            '"labor_only": la mano de obra la pone un tercero (sus recursos tienen que estar marcados como subcontratables).',
          ),
          costoUnitario: z.number().min(0).optional().describe('Precio cerrado del subcontrato por unidad. OBLIGATORIO cuando subcontractMode es "full".'),
          costBreakdown: z.object({
            materials: z.number().optional(),
            labor: z.number().optional(),
            equipment: z.number().optional(),
            subcontracted: z.number().optional(),
          }).optional().describe('Desglose agregado. SOLO valido para items simples sin BOM. Si envias materialsRequired o resourcesRequired este campo se ignora y el costo se calcula desde el BOM.'),
          materialsRequired: z.array(z.object({
            materialId: z.string().optional().describe('ID del material existente en catalogo. Usar search_materials primero. Excluyente con newMaterial.'),
            newMaterial: z.object({
              name: z.string().describe('Nombre del material (ej: "Cemento Portland 50kg")'),
              code: z.string().optional().describe('Codigo unico. Si se omite, el backend lo genera con prefijo MAT-.'),
              unit: z.string().optional().describe('Unidad de medida (kg, m3, u, etc.)'),
              description: z.string().optional(),
              classification: z.string().optional().describe('ID classification product_type'),
              defaultCost: z.number().optional().describe('Costo unitario del material. OBLIGATORIO preguntar al usuario si no esta en el archivo fuente. NUNCA inventar.'),
            }).optional().describe('Material nuevo a crear si no existe en catalogo. Excluyente con materialId.'),
            quantityNeeded: z.number().describe('Cantidad de este material necesaria para producir 1 unidad del item (ej: 0.35 m3 de hormigon por m2 de losa)'),
            unitCost: z.number().optional().describe('Costo unitario especifico para esta receta. Si se omite, se usa el defaultCost del material.'),
          })).optional().describe('BOM de materiales del item. Obligatorio para items compuestos (APU).'),
          resourcesRequired: z.array(z.object({
            resourceId: z.string().optional().describe('ID del recurso existente (mano de obra o maquinaria). Usar search_resources primero. Excluyente con newResource.'),
            newResource: z.object({
              name: z.string().describe('Nombre del recurso (ej: "Oficial Albañil", "Retroexcavadora CAT 320")'),
              code: z.string().optional().describe('Codigo unico. Si se omite, el backend lo genera con prefijo MO- (labor) o EQ- (tools_machinery).'),
              type: z.enum(['labor', 'tools_machinery']).describe('"labor" para personas (oficiales, ayudantes, especialistas). "tools_machinery" para maquinaria y herramientas. Inferir cuando es obvio por el nombre; preguntar al usuario si es ambiguo.'),
              costRate: z.number().describe('Costo unitario del recurso (€/hora, €/dia, etc.). OBLIGATORIO preguntar al usuario si no esta en el archivo fuente.'),
              costRateType: z.enum(['hourly', 'daily', 'fixed', 'unit', 'm2', 'm3']).optional().describe('Unidad del costo. Default "hourly".'),
              description: z.string().optional(),
            }).optional().describe('Recurso nuevo a crear si no existe. Excluyente con resourceId.'),
            quantity: z.number().describe('Numero de UNIDADES del recurso que trabajan en paralelo (ej: 2 oficiales a la vez). DEFAULT 1, salvo que el usuario explicite mas de uno. NUNCA poner aqui las horas/dias planificados.'),
            hoursPerUnit: z.number().optional().describe('Horas (o dias si costRateType="daily") PLANIFICADAS de este recurso por 1 unidad del item. AQUI van las horas estimadas. Mandar SIEMPRE: sin este valor el recurso queda en 0 horas.'),
            estimatedCost: z.number().optional().describe('Costo del recurso en este APU. OBLIGATORIO mandarlo: el backend NO lo calcula. Formula: hoursPerUnit × costRate (tarifa del recurso). Si se omite, el recurso aporta 0 al costo del item.'),
          })).optional().describe('BOM de recursos productivos (mano de obra + maquinaria) del item. Obligatorio para items compuestos (APU).'),
        }).optional().describe('Producto nuevo a crear. Usar SOLO si no existe productId. Si es un APU compuesto, llenar materialsRequired y resourcesRequired.'),
      })).describe('Array de items a crear (max 200 por batch)'),
    }),
    method: 'POST',
    endpoint: '/budgets/:budgetId/items/batch',
  },
  approve_budget: {
    description:
      'Aprueba un presupuesto y lo convierte en proyecto: crea obra, almacen, tareas y ordenes automaticamente. ' +
      'CERP exige definir en el mismo paso como se mide el coste real (costProfile) y como se factura la obra (incomeConfig): ' +
      'sin ellos responde 400 CONVERSION_CONFIG_REQUIRED con `missing`. NUNCA los elijas por el usuario: preguntale ambos antes. ' +
      'Si responde 409 BUDGET_NOT_SENT, el presupuesto sigue en borrador y en esa empresa solo se aprueba uno enviado: no reintentar; pedirle al usuario que lo marque como enviado en CERP y aprobarlo cuando confirme que ya lo hizo.',
    schema: z.object({
      budgetId: z.string().describe('ID del presupuesto'),
      costProfile: z
        .enum(['solo_produccion', 'solo_subcontratados', 'mixto'])
        .describe(
          'Centro de Costos — de donde sale el coste real. "solo_produccion": reportes de produccion (partes de obra) confirmados. ' +
            '"solo_subcontratados": facturas de proveedores subcontratados. "mixto": reportes de produccion + facturas generales y subcontratadas. ' +
            'Los gastos suman siempre. Preguntale al usuario; no lo deduzcas.'
        ),
      incomeConfig: z
        .object({
          type: z
            .enum(['certifications', 'quotas'])
            .describe(
              'Ingresos — como se factura la obra. "certifications": certificando el avance de las ordenes de construccion (conectado con Ventas). ' +
                '"quotas": pagos de importe y fecha fijos (plan de pagos pactado).'
            ),
          quotaPlan: z
            .object({
              count: z.number().int().min(1).max(120).describe('Cantidad de cuotas.'),
              frequency: z
                .enum(['monthly', 'bimonthly', 'quarterly', 'semiannual'])
                .describe('Cada cuanto cae una cuota: mensual, bimestral, trimestral o semestral.'),
              firstDate: z.string().describe('Fecha de la primera cuota, YYYY-MM-DD.'),
            })
            .optional()
            .describe(
              'OBLIGATORIO si type es "quotas" (se ignora con "certifications"). CERP reparte el presupuesto total en cuotas iguales; ' +
                'el usuario ajusta importes y fechas despues en la pestaña Ingresos.'
            ),
        })
        .describe('Ingresos del proyecto. Preguntale al usuario; no lo deduzcas.'),
    }),
    method: 'POST',
    endpoint: '/budgets/:budgetId/approve',
  },
  update_cost_items: {
    description: 'Configura el Coeficiente K del presupuesto (costos indirectos): Gastos Generales (GG), Beneficio Industrial (BI) y otros. Cada concepto tiene un grupo: 1=pre-financieros (sobre el PEM), 2=financieros (sobre el Subtotal 1), 3=beneficios (sobre el Subtotal 2). Reemplaza la lista completa. Los impuestos (IVA) NO van aca: se cargan con update_budget_taxes.',
    schema: z.object({
      budgetId: z.string().describe('ID del presupuesto'),
      costItems: z.array(z.object({
        order: z.number().describe('Orden de aplicacion'),
        name: z.string().describe('Nombre del costo (ej: "Gastos Generales", "Beneficio Industrial")'),
        // RQM-133: 'calculated' no existe para el ERP (valia 0 en todo el sistema).
        costType: z.enum(['variable', 'fixed']).describe('"variable" = porcentaje sobre la base del grupo; "fixed" = monto fijo'),
        percentage: z.number().optional().describe('Porcentaje (solo para costType "variable"; ej: 13 para GG, 6 para BI)'),
        fixedAmount: z.number().optional().describe('Monto fijo (solo para costType "fixed")'),
        group: z.number().min(1).max(3).describe('Grupo: 1=pre-financieros (GG, BI), 2=financieros, 3=beneficios'),
      })).describe('Array de costos indirectos a configurar'),
    }),
    method: 'PUT',
    endpoint: '/budgets/:budgetId/cost-items',
  },
  list_taxes: {
    description: 'Impuestos de venta del catalogo de la empresa (IVA y otros, y retenciones). Devuelve _id, name, rate y withholding. Usalo para elegir el taxId que va en update_budget_taxes.',
    schema: z.object({}),
    method: 'GET',
    endpoint: '/taxes',
    transformArgs: (args) => ({ ...args, type: 'sales' }),
  },
  update_budget_taxes: {
    description: 'Configura la seccion Impuestos del presupuesto (IVA, otros impuestos y retenciones), que se calcula sobre el Subtotal 3 del Coeficiente K. Reemplaza la lista completa: manda TODOS los impuestos que tiene que tener, incluidos los que ya tenia (budgetTaxes de get_budget_details), o se pierden. Los taxId salen de list_taxes; el nombre y la tasa los pone el catalogo. Conserva a que capitulos se aplica cada impuesto que ya estaba; para cambiar eso, set_budget_tax_scope.',
    schema: z.object({
      budgetId: z.string().describe('ID del presupuesto'),
      taxIds: z.array(z.string()).describe('IDs de impuestos del catalogo (list_taxes). Vacio = sin impuestos'),
    }),
    method: 'PUT',
    endpoint: '/budgets/:budgetId/taxes',
    transformArgs: (args) => {
      const { taxIds, ...rest } = args as { taxIds?: string[] }
      // Sin repetidos: el backend no deduplica y un taxId dos veces cobraria el impuesto dos veces.
      return { ...rest, taxes: [...new Set(taxIds || [])].map((taxId) => ({ taxId })) }
    },
  },
  recalculate_budget: {
    description: 'Recalcula TODOS los costos del presupuesto: items, capitulos, totales y costos finales. Llamar despues de agregar o modificar items.',
    schema: z.object({
      budgetId: z.string().describe('ID del presupuesto'),
    }),
    method: 'POST',
    endpoint: '/budgets/:budgetId/recalculate',
  },
  get_products: {
    description: 'Lista los productos/materiales del catalogo de la empresa con su desglose de costos (materiales, mano de obra, equipos, subcontratado). Util para buscar productos existentes antes de agregar items al presupuesto.',
    schema: z.object({
      search: z.string().optional().describe('Texto de busqueda por nombre o codigo'),
      limit: limitParam(100, 'Limite de resultados (default 50)'),
    }),
    method: 'GET',
    endpoint: '/budgets/products',
  },

  // ============================================================
  // TASKS — Read & Write
  // ============================================================
  get_task_details: {
    description: 'Detalle de una tarea: subtareas, centro de costos, estado.',
    schema: z.object({
      taskId: z.string().describe('ID de la tarea'),
    }),
    method: 'GET',
    endpoint: '/tasks/:taskId',
  },
  get_project_tasks: {
    description: 'Lista las tareas de un proyecto con subtareas anidadas.',
    schema: z.object({
      projectId: z.string().describe('ID del proyecto'),
    }),
    method: 'GET',
    endpoint: '/projects/:projectId/tasks-with-subtasks',
  },
  create_task: {
    description: 'Crea una nueva tarea dentro de un proyecto. SOLO para proyectos con presupuesto ya aprobado (status "planning" o posterior): en status "budget" responde 409 PROJECT_IN_BUDGET — ahi el cronograma va en los capitulos con update_budget_item (startDate/endDate). Los campos name, startDate, endDate y status son OBLIGATORIOS (el API los exige). Para el cronograma de obra: crear las tareas con sus fechas reales de inicio y fin.',
    schema: z.object({
      projectId: z.string().describe('ID del proyecto'),
      name: z.string().describe('Nombre de la tarea'),
      startDate: z.string().describe('Fecha de inicio ISO 8601 (ej: "2026-07-01"). OBLIGATORIO'),
      endDate: z.string().describe('Fecha de fin ISO 8601. OBLIGATORIO'),
      status: z.enum(['planning', 'pending', 'execution', 'paused', 'completed', 'cancelled']).describe('Estado inicial. OBLIGATORIO. Usar "planning" para tareas de cronograma futuro, "pending" si esta lista para arrancar'),
      description: z.string().optional(),
      parentTaskId: z.string().optional().describe('ID de tarea padre (para subtareas)'),
    }),
    method: 'POST',
    endpoint: '/projects/:projectId/tasks',
    fieldMap: { parentTaskId: 'parent_task_id' },
  },
  update_task: {
    description: 'Actualiza nombre, descripcion, estado, prioridad o avance de una tarea existente. NO usar para fechas de un proyecto aprobado (status "planning" o posterior): las fechas del cronograma se cambian con schedule_preview_dates / schedule_preview_shift + schedule_apply_change (si schedule_find_activities no encuentra la tarea, reintentar la busqueda o preguntar al usuario, nunca caer aca). NOTA: si la tarea tiene subtareas, el progreso se calcula automaticamente y no se puede setear a mano.',
    schema: z.object({
      taskId: z.string().describe('ID de la tarea'),
      name: z.string().optional(),
      description: z.string().optional(),
      status: z.enum(['planning', 'pending', 'execution', 'paused', 'completed', 'cancelled']).optional(),
      startDate: z.string().optional().describe('NO usar en proyectos aprobados: las fechas del cronograma van por schedule_preview_dates + schedule_apply_change'),
      endDate: z.string().optional().describe('NO usar en proyectos aprobados: las fechas del cronograma van por schedule_preview_dates + schedule_apply_change'),
      priority: z.enum(['None', 'Low', 'Medium', 'High']).optional().describe('Prioridad de la tarea'),
      progress: z.number().min(0).max(100).optional().describe('Porcentaje de avance (0-100). Solo en tareas SIN subtareas'),
    }),
    method: 'PUT',
    endpoint: '/tasks/:taskId',
    fieldMap: { startDate: 'start_date', endDate: 'end_date', progress: 'percent_complete' },
  },
  delete_task: {
    description: 'Elimina una tarea del proyecto (borrado logico). Usar con cuidado: confirmar con el usuario antes de borrar.',
    schema: z.object({
      taskId: z.string().describe('ID de la tarea a eliminar'),
    }),
    method: 'DELETE',
    endpoint: '/tasks/:taskId',
  },
  create_tasks_batch: {
    description:
      'Crea MULTIPLES tareas de cronograma en un proyecto en UNA sola llamada, de forma IDEMPOTENTE y reanudable. SOLO para proyectos con presupuesto ya aprobado (status "planning" o posterior): en status "budget" responde 409 PROJECT_IN_BUDGET — ahi el cronograma va en los capitulos con update_budget_item (startDate/endDate), y las tareas nacen al aprobar. USAR SIEMPRE en vez de create_task cuando hay mas de 3 tareas (cronogramas, planes de obra). Enviar los PADRES ANTES que sus hijos en el array y referenciarlos con parentKey. REANUDACION: si la carga se corta (timeout, cierre de la app), REPETIR la misma llamada con el MISMO lote completo — las tareas ya creadas se saltan (skipped) y solo se crean las faltantes, sin duplicar. El conector trocea lotes grandes en bloques de 50 automaticamente. El resultado incluye summary {created, skipped, errors} y el detalle por tarea.',
    schema: z.object({
      projectId: z.string().describe('ID del proyecto'),
      tasks: z
        .array(
          z.object({
            key: z
              .string()
              .optional()
              .describe(
                'Clave ESTABLE y unica de la tarea dentro del proyecto (ej: el codigo de partida "3.2.1" o "cim-01"). Usarla siempre que el cronograma tenga codigos. Al reintentar una carga interrumpida, REUSAR exactamente las mismas claves: son lo que evita duplicados. Si se omite, el conector deriva una clave de nombre+fechas+padre'
              ),
            name: z.string().describe('Nombre de la tarea'),
            startDate: z.string().describe('Fecha de inicio ISO 8601 (ej: "2026-08-01"). OBLIGATORIO'),
            endDate: z.string().describe('Fecha de fin ISO 8601. OBLIGATORIO'),
            status: z
              .enum(['planning', 'pending', 'execution', 'paused', 'completed', 'cancelled'])
              .describe('Estado inicial. Usar "planning" para cronograma futuro'),
            description: z.string().optional(),
            parentKey: z
              .string()
              .optional()
              .describe('key de la tarea padre DE ESTE MISMO lote (el padre debe aparecer ANTES en el array). Excluyente con parentTaskId'),
            parentTaskId: z
              .string()
              .optional()
              .describe('ID de una tarea padre YA existente en el proyecto. Excluyente con parentKey'),
          })
        )
        .min(1)
        .max(200)
        .describe('Tareas a crear, padres antes que hijos. Max 200 por llamada'),
    }),
    method: 'POST',
    endpoint: '/projects/:projectId/tasks/batch',
  },

  // ============================================================
  // FINANCE — Read & Write
  // ============================================================
  get_project_cashflow: {
    description: 'Cashflow de un proyecto: costos presupuestados vs reales, ingresos, metricas.',
    schema: z.object({
      projectId: z.string().describe('ID del proyecto'),
    }),
    method: 'GET',
    endpoint: '/projects/:projectId/cashflow',
  },
  get_cashflow_metrics: {
    description: 'Metricas financieras del cashflow: margen, ROI, varianza.',
    schema: z.object({
      projectId: z.string().describe('ID del proyecto'),
    }),
    method: 'GET',
    endpoint: '/projects/:projectId/cashflow/metrics',
  },
  // Los gastos se mudaron de /finance/expenses a /expenses en el core (financeRoutes.ts):
  // con la ruta vieja estas dos tools respondian 404.
  get_expenses: {
    description: 'Lista gastos registrados. Filtra por proyecto, obra o rango de fechas.',
    schema: z.object({
      projectId: z.string().optional(),
      constructionSiteId: z.string().optional(),
      startDate: z.string().optional(),
      endDate: z.string().optional(),
      limit: limitParam(50),
    }),
    method: 'GET',
    endpoint: '/expenses',
    fieldMap: { startDate: 'dateFrom', endDate: 'dateTo' },
  },
  create_expense: {
    description:
      'Registra un nuevo gasto a mano (queda pendiente de aprobacion). Para cargar un gasto desde un ticket o factura en PDF, con el PDF adjunto, usar create_expense_from_document.',
    schema: z.object({
      projectId: z.string().describe('ID del proyecto'),
      constructionSiteId: z.string().describe('ID de la obra'),
      amount: z.number().describe('Monto del gasto'),
      description: z.string().describe('Descripcion del gasto'),
      category: z.enum(['gastos', 'materiales', 'mano_de_obra', 'herramientas', 'transporte', 'servicios', 'otros']).optional(),
      date: z.string().optional().describe('Fecha ISO 8601. Si no se indica, hoy'),
    }),
    method: 'POST',
    endpoint: '/expenses',
    // El core exige `date`: sin ella el alta responde 400.
    transformArgs: (args) => ({ ...args, date: (args as { date?: string }).date || new Date().toISOString().slice(0, 10) }),
  },
  create_income: {
    description: 'Registra un nuevo ingreso.',
    schema: z.object({
      constructionSiteId: z.string().describe('ID de la obra'),
      amount: z.number().describe('Monto del ingreso'),
      description: z.string().describe('Descripcion'),
      date: z.string().optional(),
    }),
    method: 'POST',
    endpoint: '/finance/incomes',
  },
  get_financial_summary: {
    description: 'Resumen financiero general: totales de ingresos, gastos, balance.',
    schema: z.object({}),
    method: 'GET',
    endpoint: '/finance/summary',
  },

  // ============================================================
  // MATERIALS & WAREHOUSE — Read & Write
  // ============================================================
  search_materials: {
    description:
      'Busca articulos del catalogo de la empresa: MATERIALES e ITEMS, que son cosas distintas. ' +
      'Un MATERIAL es un insumo que se compra y se consume (cemento, canos, cajas). Un ITEM es una partida: un trabajo con composicion propia, o 100% subcontratado. ' +
      'Los separa el campo `nature` de cada resultado: "item" es item; "material" o ausente (articulos viejos) es material. Mira siempre `nature` y no confundas uno con otro. ' +
      'Busca por nombre, codigo, descripcion o codigo de proveedor, igual que el buscador de la web. Usar SIEMPRE antes de crear uno nuevo para no duplicar.',
    schema: z.object({
      searchTerm: z.string().optional().describe('Texto a buscar en nombre, codigo, descripcion o codigo de proveedor. Si el usuario te dio un nombre o codigo, pasalo tal cual. Sin este campo devuelve el catalogo entero.'),
      lowStock: z.boolean().optional().describe('Solo articulos por debajo del stock minimo'),
      forPurchase: z.boolean().optional().describe('Solo lo que se puede comprar en una orden de compra: materiales + subcontratados 100% (excluye los de mano de obra subcontratada)'),
      nature: z.enum(['material', 'item']).optional().describe('Filtrar por tipo: "material" (insumos; incluye los articulos viejos sin nature) o "item" (partidas). Sin este campo devuelve los dos.'),
      limit: limitParam(50, 'Cuantos devolver (default 50 cuando hay searchTerm)'),
    }),
    method: 'GET',
    endpoint: '/items',
    // El API espera `search`; la tool expone `searchTerm` (nombre historico, ya usado
    // en los prompts). Sin este mapeo el termino se perdia y la busqueda devolvia el
    // catalogo entero como si no hubiera coincidencias que filtrar.
    fieldMap: { searchTerm: 'search' },
  },
  search_resources: {
    description: 'Busca recursos productivos (mano de obra y maquinaria) en el catalogo de la empresa por nombre o codigo. Usar ANTES de crear un recurso nuevo, para evitar duplicados. Cada recurso trae su proveedor (supplierContactId, con el nombre) si lo ejecuta un subcontratista.',
    schema: z.object({
      searchTerm: z.string().min(1).describe('Texto de busqueda por nombre o codigo del recurso. OBLIGATORIO: usar al menos una palabra clave del nombre del recurso buscado para evitar listar todo el catalogo.'),
      type: z.enum(['labor', 'tools_machinery']).optional().describe('Filtrar por tipo de recurso: "labor" para mano de obra, "tools_machinery" para maquinaria/herramientas'),
      limit: limitParam(50, 'Limite de resultados (default 20)'),
    }),
    method: 'GET',
    endpoint: '/resources',
  },
  create_material: {
    description:
      'Crea un MATERIAL en el catalogo de la empresa: un insumo suelto que se compra y se consume (cemento, chapa, tornillos, arena). ' +
      'Tiene stock, proveedores y precio; NO tiene composicion. ' +
      'NO es lo mismo que una PARTIDA (un trabajo: "muro de ladrillo hueco", "sustitucion de peldaños", cualquier cosa subcontratada): para eso esta create_item. ' +
      'Ante la duda: si se mide en unidades de compra y entra al almacen, es material; si es un trabajo que se presupuesta y se ejecuta, es una partida. ' +
      'Buscar antes con search_materials para no duplicar. ' +
      'code es OPCIONAL: si el usuario da uno, usar ese; si no, NO pedirlo ni inventarlo: omitir code y CERP asigna el siguiente de la empresa (MAT-0001, MAT-0002…). ' +
      'Al confirmar, decir que el codigo lo asigna CERP; despues de crear, decir el codigo que devuelve la respuesta (code).',
    schema: z.object({
      name: z.string().describe('Nombre del material'),
      code: z
        .string()
        .optional()
        .describe('Codigo unico en la empresa. OPCIONAL: solo el que dio el usuario. Sin code, CERP asigna el siguiente (MAT-0001…). NUNCA inventarlo.'),
      unit: z.string().optional().describe('Unidad (kg, m, m2, m3, ml, ud, gl, etc.)'),
      description: z.string().optional().describe('Descripcion detallada (se hereda al presupuesto cuando se usa el material)'),
      classification: z.string().optional().describe('ID de la clasificacion (get_classifications). Para materiales, la de tipo "material_type".'),
      defaultCost: z.number().optional().describe('Costo unitario de referencia'),
      category: z.string().optional().describe('ID de una categoria del catalogo (ObjectId). NO es texto libre: mandar un nombre hace fallar el alta.'),
      unitValue: z.object({
        value: z.number().describe('Cuanto trae el formato de compra (ej: 50 para una bolsa de 50 kg)'),
        unit: z.string().describe('Unidad de ese contenido (kg, l, m...)'),
      }).optional().describe('Contenido del formato de compra, cuando el material se compra por bulto/bolsa/rollo.'),
      suppliers: z.array(z.object({
        supplierId: z.string().describe('ID del contacto proveedor (search_contacts)'),
        providerCode: z.string().optional().describe('Codigo con el que el proveedor identifica este material'),
      })).optional().describe('Proveedores habituales del material.'),
      minimumStock: z.number().optional().describe('Bajo este nivel el material figura como stock bajo'),
    }),
    method: 'POST',
    endpoint: '/items',
    // `nature` fijo. Si no viaja explicito el backend lo DERIVA (itemNatureCategory.ts:
    // con una classification de tipo product_type el alta termina del lado de las
    // PARTIDAS, no de los materiales) — y de que lado del catalogo queda una entrada
    // no puede depender de que campos se acordo de mandar el modelo.
    // `code` vacio no viaja: sin codigo, el core asigna el siguiente (RQM-231).
    transformArgs: (args) => {
      const { code, ...rest } = args
      const trimmedCode = typeof code === 'string' ? code.trim() : ''
      return { ...rest, ...(trimmedCode ? { code: trimmedCode } : {}), nature: 'material' }
    },
  },
  get_classifications: {
    description: 'Obtiene las clasificaciones de productos de la empresa. Buscar la que tenga type "product_type" — su ID es OBLIGATORIO al crear materiales para que aparezcan en presupuestos.',
    schema: z.object({
      type: z.string().optional().describe('Filtrar por tipo (ej: "product_type")'),
    }),
    method: 'GET',
    endpoint: '/classifications',
  },
  get_warehouse_stock: {
    description: 'Inventario por almacen: materiales, stock actual, reservado y minimo.',
    schema: z.object({
      warehouseId: z.string().optional(),
      lowStock: z.boolean().optional(),
      limit: limitParam(100),
    }),
    method: 'GET',
    endpoint: '/warehouses',
  },
  get_global_stock: {
    description: 'Stock global consolidado de todos los almacenes.',
    schema: z.object({}),
    method: 'GET',
    endpoint: '/warehouses/global-stock',
  },
  create_warehouse_transfer: {
    description: 'Crea una transferencia de materiales entre almacenes.',
    schema: z.object({
      sourceWarehouseId: z.string().describe('ID almacen origen'),
      targetWarehouseId: z.string().describe('ID almacen destino'),
      items: z.array(z.object({
        itemId: z.string(),
        quantity: z.number(),
      })),
      notes: z.string().optional(),
    }),
    method: 'POST',
    endpoint: '/warehouse-transfers',
  },

  // ============================================================
  // DELIVERY NOTES
  // ============================================================
  get_delivery_notes: {
    description: 'Lista albaranes de entrega (notas de recepcion).',
    schema: z.object({
      purchaseOrderId: z.string().optional(),
      limit: limitParam(50),
    }),
    method: 'GET',
    endpoint: '/delivery-notes',
  },

  // ============================================================
  // RESOURCES — Read & Write
  // ============================================================
  get_resources: {
    description:
      'Recursos productivos (mano de obra, maquinaria). Disponibilidad, costos, asignaciones y proveedor ' +
      '(supplierContactId: el subcontratista que lo ejecuta). Con supplierContactId lista solo los recursos de ese proveedor.',
    schema: z.object({
      type: z.enum(['labor', 'tools_machinery']).optional(),
      status: z.enum(['available', 'occupied', 'maintenance', 'retired']).optional(),
      supplierContactId: z.string().optional().describe('ID del contacto proveedor o contratista (search_contacts): solo sus recursos.'),
      limit: limitParam(50),
    }),
    method: 'GET',
    endpoint: '/resources',
  },
  create_resource: {
    description:
      'Crea un recurso productivo: mano de obra (oficial, peon, especialista) o maquinaria/herramienta. ' +
      'code, costRate y costRateType son OBLIGATORIOS — el modelo los exige y sin ellos el alta falla. ' +
      'Buscar antes con search_resources para no duplicar.',
    schema: z.object({
      name: z.string().describe('Nombre del recurso (ej: "Oficial albañil", "Retroexcavadora CAT 320")'),
      code: z.string().min(1).describe('Codigo unico en la empresa (ej: "MO-OF-001"). OBLIGATORIO.'),
      type: z.enum(['labor', 'tools_machinery']).describe('"labor" para personas, "tools_machinery" para maquinaria y herramientas'),
      costRate: z.number().min(0).describe('Tarifa del recurso en la unidad de costRateType. OBLIGATORIO: preguntarsela al usuario, NUNCA inventarla.'),
      costRateType: z.enum(['hourly', 'daily', 'fixed', 'unit', 'm2', 'm3']).describe('Unidad de la tarifa: por hora, por dia, fija, por unidad producida, por m2 o por m3.'),
      hoursPerDay: z.number().min(0.5).max(24).optional().describe('Horas que representa un dia. Solo para costRateType "daily" (default 8).'),
      canBeSubcontracted: z.boolean().optional().describe('true si el recurso lo puede aportar un subcontratista. OBLIGATORIO en true para usarlo en una partida con subcontractMode "labor_only".'),
      supplierContactId: z.string().optional().describe(
        'Proveedor o contratista que ejecuta el recurso (ID de search_contacts). Opcional y solo con canBeSubcontracted en true. ' +
        'La certificacion a ese proveedor trae solo la mano de obra reportada de sus recursos; sin proveedor se le certifica al de la orden.'
      ),
      status: z.enum(['available', 'occupied', 'maintenance', 'retired']).optional().describe('Estado (default "available")'),
      description: z.string().optional(),
      currency: z.string().optional().describe('Moneda de la tarifa (default EUR)'),
    }),
    method: 'POST',
    endpoint: '/resources',
  },
  assign_resource: {
    description: 'Asigna un recurso a una orden de construccion.',
    schema: z.object({
      resourceId: z.string().describe('ID del recurso'),
      constructionOrderId: z.string().describe('ID de la orden'),
      startDate: z.string().optional(),
      endDate: z.string().optional(),
    }),
    method: 'POST',
    endpoint: '/resources/:resourceId/assign',
  },

  // ============================================================
  // CONTACTS — Read & Write
  // ============================================================
  search_contacts: {
    description:
      'Busca contactos de la empresa (proveedores, clientes, subcontratistas) por nombre, email, cargo o departamento. ' +
      'Devuelve TODAS las coincidencias (el backend no pagina este listado). Usar SIEMPRE antes de create_contact para no duplicar un proveedor.',
    schema: z.object({
      searchTerm: z.string().optional().describe('Texto a buscar en nombre, email, cargo o departamento. Sin este campo devuelve la agenda entera.'),
      category: z.enum(['client', 'supplier', 'contractor', 'employee', 'partner', 'lead', 'other']).optional().describe(
        'Filtrar por categoria del tipo de contacto (ej: "supplier" para proveedores). OJO: los contactos SIN tipo asignado pasan igual este filtro.',
      ),
      contactType: z.string().optional().describe('ID de un tipo de contacto concreto (get_contact_types)'),
      isActive: z.boolean().optional().describe('Solo activos (true) o solo inactivos (false)'),
    }),
    method: 'GET',
    endpoint: '/contacts',
    // El API espera `q`; la tool expone `searchTerm` (nombre historico, ya usado en
    // los prompts). Sin este mapeo el termino se perdia y la busqueda devolvia la
    // agenda completa.
    fieldMap: { searchTerm: 'q' },
  },
  create_contact: {
    description:
      'Crea un contacto nuevo (proveedor, cliente, subcontratista). Buscarlo antes con search_contacts: un proveedor duplicado ensucia todas las ordenes de compra futuras. ' +
      'Para que despues aparezca como proveedor en los filtros conviene mandar contactType con el ID del tipo "Proveedor" (get_contact_types con category "supplier").',
    schema: z.object({
      name: z.string().describe('Nombre completo o razon social'),
      type: z.enum(['individual', 'company']).describe('"company" para una empresa, "individual" para una persona'),
      taxId: z.string().optional().describe('CIF / NIF / CUIT'),
      email: z.string().optional(),
      phone: z.string().optional(),
      address: z.string().optional().describe('Direccion en una linea'),
      contactType: z.string().optional().describe('ID del tipo de contacto (get_contact_types). Es lo que lo clasifica como proveedor/cliente en el ERP.'),
      category: z.enum(['supplier', 'client', 'contractor', 'other']).optional().describe('Etiqueta suelta de para que se da de alta. NO reemplaza a contactType.'),
      notes: z.string().optional().describe('Descripcion / notas del contacto'),
    }),
    method: 'POST',
    endpoint: '/contacts',
    // `notes` es el nombre historico de la tool; el modelo de datos lo llama `description`.
    fieldMap: { notes: 'description' },
    // La direccion viaja como subdocumento (`mailingAddress`) y la categoria como
    // etiqueta: mandadas planas, Mongoose las descartaba en silencio y el contacto
    // quedaba sin direccion.
    transformArgs: (args) => {
      const { address, category, ...rest } = args as { address?: string; category?: string }
      return {
        ...rest,
        ...(address ? { mailingAddress: { street: address } } : {}),
        ...(category ? { tags: [category] } : {}),
      }
    },
  },
  get_contact_types: {
    description: 'Lista los tipos de contacto disponibles (Proveedor, Cliente, Contratista...). Su ID es lo que va en contactType al crear un contacto.',
    schema: z.object({
      category: z.enum(['client', 'supplier', 'contractor', 'employee', 'partner', 'lead', 'other']).optional().describe('Filtrar por categoria (ej: "supplier")'),
    }),
    method: 'GET',
    endpoint: '/contact-types',
  },

  // ============================================================
  // PRODUCTION REPORTS — Read & Write
  // ============================================================
  get_production_reports: {
    description: 'Lista reportes de produccion de una obra.',
    schema: z.object({
      siteId: z.string().describe('ID de la obra'),
    }),
    method: 'GET',
    endpoint: '/production-reports/site/:siteId',
  },
  create_production_report: {
    description:
      'Crea un parte de produccion (parte diario de obra) en BORRADOR: avance de las ordenes de construccion (OC), materiales consumidos y horas de recursos (mano de obra, equipos). ' +
      'Se confirma despues desde la web; recien confirmado cuenta en el coste y en las certificaciones. ' +
      'Antes: get_construction_orders para los IDs de las OC de la obra y get_construction_order_details de cada OC para sus materiales y recursos asignados (resources_assigned). Nunca inventes IDs. ' +
      'Cada recurso va SIEMPRE con la OC en la que trabajo (relatedOrderId): si el parte tiene una sola OC en production se usa esa; con varias, preguntale al usuario en cual trabajo cada recurso. ' +
      'Sin la OC esas horas no cuentan en el coste de la obra ni en la certificacion al proveedor del recurso. ' +
      'Un parte de solo recursos o materiales tambien lleva la OC en production, con quantityExecuted 0.',
    schema: z.object({
      constructionSiteId: z.string().describe('ID de la obra (get_construction_sites)'),
      productionDate: z
        .string()
        .regex(ISO_DATE_RE, 'Formato YYYY-MM-DD')
        .optional()
        .describe('Fecha del trabajo (no la de carga), YYYY-MM-DD. Sin este campo se usa la fecha de hoy.'),
      production: z
        .array(
          z.object({
            constructionOrderId: z.string().describe('ID de la OC (get_construction_orders)'),
            quantityExecuted: z.number().min(0).describe('Cantidad ejecutada en la jornada, en la unidad de la OC. 0 si solo hay recursos, materiales o una incidencia.'),
            unit: z.string().optional().describe('Unidad de la OC. Si no la sabes, omitila: se toma de la OC.'),
            incidentType: z.string().optional().describe('Key del tipo de incidencia, si el usuario reporta una sobre esta OC (ej: "missing_materials", "weather_conditions", "absenteeism"; la empresa puede tener tipos propios). Si no existe, el parte no se crea y el error lo dice.'),
            incidentNotes: z.string().optional().describe('Descripcion de la incidencia con las palabras del usuario'),
          }),
        )
        .optional()
        .describe('Avance de las OC de la jornada. Incluí tambien las OC de los recursos y materiales del parte aunque no tengan avance (quantityExecuted 0).'),
      materialsConsumed: z
        .array(
          z.object({
            materialId: z.string().describe('ID del material (get_construction_order_details de la OC o search_materials)'),
            quantity: z.number().min(0).describe('Cantidad consumida'),
            unit: z.string().optional().describe('Unidad del material. Si no la sabes, omitila: se toma del material.'),
            relatedOrderId: z.string().optional().describe('ID de la OC donde se consumio. Si el parte tiene una sola OC en production y lo omitis, se usa esa.'),
          }),
        )
        .optional()
        .describe('Materiales consumidos en la jornada'),
      resourcesUsed: z
        .array(
          z.object({
            resourceId: z.string().describe('ID del recurso: el resourceId de resources_assigned que devuelve get_construction_order_details de la OC indicada en relatedOrderId'),
            quantity: z.number().min(0).describe('Recursos por hora: numero de personas o equipos (3 operarios → 3), NO horas. Recursos por dia, unidad, m² o m³: siempre 1.'),
            executedHours: z
              .number()
              .min(0)
              .describe(
                'Cantidad ejecutada por cada unidad del recurso. Por hora: horas (3 peones × 8 h → quantity 3, executedHours 8; "20 h de peon" → quantity 1, executedHours 20). ' +
                  'Por dia: dias × horas por dia del recurso. Por unidad, m² o m³: unidades, m² o m³ ejecutados (50 u. → quantity 1, executedHours 50).',
              ),
            unit: z.string().optional().describe('Unidad del recurso (hours, days, unit...). Si no la sabes, omitila: se toma del recurso.'),
            relatedOrderId: z
              .string()
              .optional()
              .describe('ID de la OC en la que trabajo el recurso. OBLIGATORIO salvo que el parte tenga una sola OC en production (entonces se usa esa).'),
          }),
        )
        .optional()
        .describe('Recursos usados en la jornada: mano de obra y equipos'),
      generalNotes: z.string().optional().describe('Notas generales del parte'),
    }),
    method: 'POST',
    endpoint: '/production-reports',
    // El API exige `productionDate` y las tres listas con su OC. Antes la tool mandaba
    // `date`/`constructionOrderId`/`notes` sueltos: el parte fallaba por falta de fecha
    // o quedaba vacio. Ademas cierra la regla del canal de WhatsApp: un recurso sin OC
    // no suma al coste ni a la certificacion al proveedor, asi que con una sola OC en
    // el parte se completa con esa y con varias se corta y se le pide al modelo que pregunte.
    transformArgs: (args) => {
      const {
        productionDate,
        production = [],
        materialsConsumed = [],
        resourcesUsed = [],
        ...rest
      } = args as {
        productionDate?: string
        production?: Array<{ constructionOrderId: string }>
        materialsConsumed?: Array<{ relatedOrderId?: string }>
        resourcesUsed?: Array<{ resourceId: string; relatedOrderId?: string }>
      }
      const orderIds = [...new Set(production.map((p) => p.constructionOrderId))]
      const onlyOrder = orderIds.length === 1 ? orderIds[0] : undefined

      const missing = resourcesUsed.filter((r) => !r.relatedOrderId).map((r) => r.resourceId)
      if (missing.length > 0 && !onlyOrder) {
        throw new Error(
          `Los recursos ${missing.join(', ')} no tienen relatedOrderId y el parte tiene ${orderIds.length} OC en production. ` +
            'Preguntale al usuario en que orden trabajo cada uno y volve a llamar con relatedOrderId: sin la OC esas horas no cuentan en el coste ni en la certificacion al proveedor.',
        )
      }

      return {
        ...rest,
        productionDate: productionDate ?? localToday(),
        source: 'api',
        production,
        materialsConsumed: materialsConsumed.map((m) => ({ ...m, relatedOrderId: m.relatedOrderId ?? onlyOrder })),
        resourcesUsed: resourcesUsed.map((r) => ({ ...r, relatedOrderId: r.relatedOrderId ?? onlyOrder })),
      }
    },
  },

  // ============================================================
  // WORK CERTIFICATIONS — Read & Write
  // ============================================================
  get_work_certifications: {
    description: 'Lista certificaciones de obra.',
    schema: z.object({
      constructionSiteId: z.string().optional(),
    }),
    method: 'GET',
    endpoint: '/work-certifications',
  },
  get_work_certification_preview: {
    description:
      'Vista previa de una certificacion de obra SIN crearla: las lineas que armaria CERP con los partes de produccion CONFIRMADOS del periodo y los avisos. Llamarla SIEMPRE antes de create_work_certification, con los mismos parametros, y mostrarle al usuario las lineas y los avisos. ' +
      'En meta: overlappingCertification = ya hay una certificacion de ese destinatario que se pisa con el periodo (create va a fallar: proponer otro periodo); ' +
      'suggestedPeriodStart = el dia siguiente al fin de la ultima certificacion de ese destinatario (buen inicio de periodo); ' +
      'unassignedLabor = horas reportadas de recursos del proveedor sin OC en el parte: NO se certifican hasta asignarles la OC en el parte desde la web.',
    schema: z.object(certificationTargetShape()),
    method: 'GET',
    endpoint: '/work-certifications/lines-preview',
    transformArgs: (args) => assertCertificationRecipient(args),
  },
  create_work_certification: {
    description:
      'Crea una certificacion de obra en borrador para un destinatario y un periodo. Las lineas NO se mandan: CERP las arma con los partes de produccion CONFIRMADOS del periodo ' +
      '(a un proveedor, solo la mano de obra reportada de SUS recursos y las OC de su encabezado; a un cliente, a precio de venta). ' +
      'Antes: get_work_certification_preview con los mismos parametros, mostrar las lineas y avisos, y crear solo con el OK del usuario. ' +
      'Si responde 409 CERT_PERIOD_OVERLAP, el periodo se pisa con otra certificacion del mismo destinatario: proponer otro periodo, no reintentar igual. ' +
      'Si responde CERT_LINE_OVER_CONTRACT, alguna linea supera lo contratado: explicar cuales y reintentar con allowOverProgress solo si el usuario lo autoriza expresamente. ' +
      'EXCEPCION, obras que se gestionan por partidas (el error trae changeOrder: true o pide una orden de cambio): ahi allowOverProgress no vale; no ofrecerlo ni reintentar, la cantidad contratada se amplia en CERP con una orden de cambio. ' +
      'Otros rechazos de esas obras, que se explican con el mensaje del error y sin reintentar igual: CERT_OVER_EXECUTED (se certifica mas de lo hecho: falta reportar avance), ' +
      'CERT_ITEM_UNPRICED (hay partidas sin precio), CERT_OPEN_EXISTS (el cliente ya tiene una certificacion sin cerrar en la obra: certificarla o borrarla en CERP antes de crear otra). ' +
      'CERT_REPORT_IN_PROGRESS y WORK_CERTIFICATION_BUSY son momentaneos: esperar unos segundos y reintentar una vez.',
    schema: z.object({
      ...certificationTargetShape(),
      allowOverProgress: z
        .boolean()
        .optional()
        .describe('true SOLO si el usuario autorizo expresamente certificar por encima de lo contratado, despues de un error CERT_LINE_OVER_CONTRACT. No vale si el error pide una orden de cambio'),
    }),
    method: 'POST',
    endpoint: '/work-certifications',
    // Antes la tool mandaba `name`/`notes`, que el API ignora, y ninguno de los
    // campos obligatorios (destinatario y periodo): siempre respondia 400.
    transformArgs: (args) => assertCertificationRecipient(args),
  },

  // ============================================================
  // DAILY REPORTS
  // ============================================================
  create_daily_report: {
    description: 'Crea un parte diario de obra.',
    schema: z.object({
      constructionSiteId: z.string().describe('ID de la obra'),
      date: z.string().optional(),
      weather: z.string().optional(),
      notes: z.string().optional(),
      workersCount: z.number().optional(),
    }),
    method: 'POST',
    endpoint: '/daily-reports',
  },

  // ============================================================
  // STATISTICS & ANALYTICS
  // ============================================================
  get_purchase_stats: {
    description: 'Estadisticas de compras: totales, por estado, por proveedor.',
    schema: z.object({}),
    method: 'GET',
    endpoint: '/purchases/stats',
  },
  get_warehouse_stats: {
    description: 'Estadisticas de almacen: movimientos, valoracion, alertas.',
    schema: z.object({}),
    method: 'GET',
    endpoint: '/warehouses/stats',
  },
  get_resource_utilization: {
    description: 'Reporte de utilizacion de recursos: ocupacion, costos, disponibilidad.',
    schema: z.object({}),
    method: 'GET',
    endpoint: '/resources/reports/utilization',
  },
  get_contact_stats: {
    description: 'Estadisticas de contactos: total por tipo, proveedores activos.',
    schema: z.object({}),
    method: 'GET',
    endpoint: '/contacts/stats',
  },
  get_low_stock_alerts: {
    description: 'Alertas de materiales con stock bajo el minimo.',
    schema: z.object({}),
    method: 'GET',
    endpoint: '/items/low-stock',
  },

  // ============================================================
  // COMPANY & USER — Read & Write
  // ============================================================
  get_company_info: {
    description: 'Obtiene informacion completa de la empresa: nombre, datos fiscales (CUIT/NIF), direccion, telefono, industria, suscripcion, y todas las configuraciones.',
    schema: z.object({}),
    method: 'GET',
    endpoint: '/companies/settings',
  },
  get_company_settings: {
    description: 'Configuracion de la empresa: datos fiscales (legalName, taxId/CUIT/NIF), direccion, moneda, formato de numeros, modulos habilitados, permisos globales.',
    schema: z.object({}),
    method: 'GET',
    endpoint: '/companies/settings',
  },
  update_company_settings: {
    description: 'Actualiza configuracion de la empresa: datos fiscales, direccion, moneda, formato regional.',
    schema: z.object({
      businessInfo: z.object({
        legalName: z.string().optional(),
        commercialName: z.string().optional(),
        taxId: z.string().optional().describe('CUIT/NIF/Tax ID fiscal'),
        industry: z.string().optional(),
        website: z.string().optional(),
        phone: z.string().optional(),
      }).optional(),
      address: z.object({
        street: z.string().optional(),
        city: z.string().optional(),
        state: z.string().optional(),
        postalCode: z.string().optional(),
        country: z.string().optional().describe('ISO 3166-1 alpha-2: AR, ES, US'),
      }).optional(),
      regional: z.object({
        currency: z.string().optional().describe('ISO 4217: ARS, EUR, USD'),
        locale: z.string().optional().describe('es-AR, es-ES, en-US'),
        timezone: z.string().optional(),
        dateFormat: z.string().optional().describe('DD/MM/YYYY o MM/DD/YYYY'),
      }).optional(),
    }),
    method: 'PUT',
    endpoint: '/companies/settings',
  },
  get_currency_settings: {
    description: 'Configuracion de moneda de la empresa: codigo, simbolo, formato.',
    schema: z.object({}),
    method: 'GET',
    endpoint: '/companies/settings/currency',
  },
  get_current_user: {
    description: 'Obtiene datos del usuario actual: nombre, email, roles, permisos, empresa asociada.',
    schema: z.object({}),
    method: 'GET',
    endpoint: '/users/me',
  },
  get_company_users: {
    description: 'Lista todos los usuarios de la empresa con sus roles y permisos.',
    schema: z.object({}),
    method: 'GET',
    endpoint: '/users/company',
  },

  // ============================================================
  // QUOTES — Monetización de Cotización con IA
  // ============================================================
  quote_eligibility: {
    description: 'OBLIGATORIO antes de generar una cotización. Devuelve si la empresa puede cotizar ahora y si tiene una gratis disponible (trial o mensual). Cotizar NO tiene precio propio: si no hay gratis, sale de los créditos de IA del plan (`chargeModel: "credits"`, `priceCents: 0`). Bloquea si la subscripción no está activa.',
    schema: z.object({}),
    method: 'GET',
    endpoint: '/quotes/eligibility',
  },
  quote_consume_free: {
    description: 'Consume la cotización gratis disponible (trial o mensual). Llamar SOLO si quote_eligibility devolvió freeAvailable=true. Devuelve el quote creado con su id.',
    schema: z.object({
      source: z.enum(['trial_free', 'monthly_free']).describe('Fuente de la free quote según quote_eligibility.freeSource'),
    }),
    method: 'POST',
    endpoint: '/quotes/consume-free',
  },
  quote_consume_unlimited: {
    description: 'Registra una cotización para empresas con el plan CERP IA Ilimitado. Llamar SOLO si quote_eligibility devolvió unlimited=true. No hay cobro ni consumo de cuota. Devuelve el quote creado con su id para usarlo en quote_register_files.',
    schema: z.object({}),
    method: 'POST',
    endpoint: '/quotes/consume-unlimited',
  },
  quote_reserve: {
    description:
      'CORTAFUEGOS — Reserva la cotización SIN consumir nada todavía (deja un hold). Llamar UNA SOLA VEZ al arrancar el flujo, después de quote_eligibility. NUNCA cobra: el backend elige la fuente automáticamente (ilimitado → gratis → crédito prepago → créditos del plan). Devuelve { quoteId, source, lifecycle:"reserved", requiresAction }. Guardá el quoteId: lo usás en quote_commit al final. El consumo real recién se confirma en quote_commit, y SOLO si el entregable es válido.',
    schema: z.object({}),
    method: 'POST',
    endpoint: '/quotes/reserve',
  },
  quote_commit: {
    description:
      'CORTAFUEGOS — Finaliza la cotización: el backend valida el entregable contra el presupuesto persistido en CERP y, solo si es válido, consume/cobra el crédito. Llamar al FINAL, OBLIGATORIAMENTE después de recalculate_budget (los totales se leen tal cual quedaron). Devuelve { committed, validation }. Si committed=true: el crédito se aplicó correctamente. Si committed=false: el entregable no pasó la validación (validation.message explica el motivo), NO se cobró nada, el crédito quedó liberado y el presupuesto parcial quedó guardado como borrador (no se borra) — comunicá al usuario usando validation.message y ofrecé completarlo sobre ese mismo presupuesto y reintentar.',
    schema: z.object({
      id: z.string().describe('quoteId devuelto por quote_reserve'),
      budgetId: z
        .string()
        .describe('ID del ConstructionBudget generado (el budgetId real de create_budget / get_budget_by_project)'),
    }),
    method: 'POST',
    endpoint: '/quotes/:id/commit',
  },
  quote_refund: {
    description:
      'CORTAFUEGOS — Libera una reserva sin cobrar (ej: el usuario cancela el flujo antes de terminar). Devuelve el crédito al pool; el presupuesto parcial queda guardado como borrador y se puede retomar despues. Usar SOLO si abandonás la cotización antes de quote_commit.',
    schema: z.object({
      id: z.string().describe('quoteId devuelto por quote_reserve'),
      reason: z
        .enum(['user_aborted', 'preflight_fail', 'error'])
        .optional()
        .describe('Motivo del refund (default user_aborted)'),
    }),
    method: 'POST',
    endpoint: '/quotes/:id/refund',
  },
  quote_register_files: {
    description: 'OBLIGATORIO al terminar de generar la cotización. Registra los paths locales del Excel y/o PDF generados, y opcionalmente metadata (projectName, totalAmount, lineItems).',
    schema: z.object({
      id: z.string().describe('quoteId devuelto por quote_reserve'),
      excelPath: z.string().optional().describe('Ruta absoluta del .xlsx generado'),
      pdfPath: z.string().optional().describe('Ruta absoluta del .pdf/.docx generado'),
      metadata: z.object({
        projectName: z.string().optional(),
        totalAmount: z.number().optional(),
        lineItems: z.array(z.object({
          description: z.string(),
          quantity: z.number(),
          unitPrice: z.number(),
          subtotal: z.number(),
        })).optional(),
      }).optional(),
    }),
    method: 'POST',
    endpoint: '/quotes/:id/files',
  },
  // ============================================================
  // BUDGET ATTACHMENTS — Archivos adicionales del presupuesto
  // ============================================================
  get_budget_attachments: {
    description: 'Lista los archivos PDF adicionales adjuntos a un presupuesto. Llamar antes de generar el PDF de cotizacion para saber si hay PDFs que concatenar al final.',
    schema: z.object({
      projectId: z.string().describe('ID del proyecto'),
      budgetId: z.string().describe('ID del presupuesto'),
    }),
    method: 'GET',
    endpoint: '/projects/:projectId/attachments',
  },
  delete_budget_attachment: {
    description: 'Elimina un archivo PDF adjunto de un presupuesto.',
    schema: z.object({
      projectId: z.string().describe('ID del proyecto'),
      attachmentId: z.string().describe('ID del adjunto a eliminar'),
    }),
    method: 'DELETE',
    endpoint: '/projects/:projectId/attachments/:attachmentId',
  },

  quote_mark_synced: {
    description: 'Marca la cotización como sincronizada a un Budget del SaaS. Llamar después de crear el Budget en CERP via create_budget.',
    schema: z.object({
      id: z.string().describe('quoteId'),
      budgetId: z.string().describe('ID del Budget recién creado en CERP'),
    }),
    method: 'PATCH',
    endpoint: '/quotes/:id/sync',
  },
  list_quotes: {
    description: 'Lista las cotizaciones generadas por la empresa, paginado. Útil para mostrar historial.',
    schema: z.object({
      page: z.number().min(1).optional(),
      pageSize: limitParam(100),
      source: z.enum(['trial_free', 'monthly_free', 'paid_extra']).optional(),
    }),
    method: 'GET',
    endpoint: '/quotes',
  },
  // Al final de toolSchemas (no de la lista completa del servidor, donde cerpApiTools va en medio).
  get_budget_version_diff: {
    description:
      'Compara una version de presupuesto de CERP con la version anterior (la que se creo con "nueva version"): partidas añadidas, quitadas y modificadas, con su importe, y la diferencia de totales. ' +
      'Usala cuando el usuario reformula o revisa un presupuesto que ya tiene versiones en CERP, para mostrarle exactamente que cambio. ' +
      'Si responde NO_PREVIOUS_VERSION, es la primera version: no hay contra que comparar.',
    schema: z.object({
      budgetId: z.string().describe('ID de la version NUEVA del presupuesto'),
    }),
    method: 'GET',
    endpoint: '/budgets/:budgetId/version-diff',
  },
}
