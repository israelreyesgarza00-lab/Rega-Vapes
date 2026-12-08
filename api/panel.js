const { createHash, timingSafeEqual } = require('node:crypto')
const { Pool } = require('pg')
const Excel = require('exceljs')

const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 3 })
const closureFields = [
  ['Efectivo', 'cash'], ['Transferencia', 'transfer'], ['Tarjeta', 'card']
]
const closureAmount = value => typeof value === 'string' && /^\d{1,14}(\.\d{1,2})?$/.test(value)
const paymentMethods = ['Transferencia', 'Efectivo', 'Tarjeta']
const hash = value => createHash('sha256').update(value).digest()
const integer = (value, min, max) =>
  Number.isInteger(value) && value >= min && value <= max
const productId = value => /^\d{1,18}$/.test(String(value))
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value)
const money = value => typeof value === 'string' && /^\d{1,10}(\.\d{1,2})?$/.test(value)
const name = value =>
  typeof value === 'string' && value.trim().length > 0 && value.trim().length <= 100

function splitAmounts(price, units, paidAmounts) {
  if (!paidAmounts || typeof paidAmounts !== 'object') return null
  const toCents = value => {
    const [whole, fraction = ''] = value.split('.')
    return BigInt((whole || '0') + fraction.padEnd(2, '0'))
  }
  const total = toCents(price) * BigInt(units)
  const shares = []
  for (const method of paymentMethods) {
    const value = paidAmounts[method] || '0'
    if (typeof value !== 'string' || !/^(?:\d{1,16}(?:\.\d{1,2})?|\.\d{1,2})$/.test(value)) return null
    const cents = toCents(value)
    if (cents > 0n) shares.push({ method, cents })
  }
  if (shares.length < 2 || shares.reduce((sum, row) => sum + row.cents, 0n) !== total) return null
  return Object.fromEntries(shares.map(({ method, cents }) => [
    method, { cents: cents.toString(), percent: (Number(cents * 10000n / total) / 100).toFixed(2) }
  ]))
}

function splitPayment(price, units, percentages) {
  if (!percentages || typeof percentages !== 'object') return null
  const shares = paymentMethods.map((method, index) => {
    const percent = percentages[method]
    if (typeof percent !== 'string' || !/^\d{1,3}(\.\d{1,2})?$/.test(percent)) return null
    const [whole, decimal = ''] = percent.split('.')
    return { method, index, percent, points: BigInt(whole + decimal.padEnd(2, '0')) }
  })
  if (shares.includes(null) || shares.filter(row => row.points > 0n).length < 2
      || shares.reduce((sum, row) => sum + row.points, 0n) !== 10000n) return null

  const [whole, decimal = ''] = price.split('.')
  const total = BigInt(whole + decimal.padEnd(2, '0')) * BigInt(units)
  for (const row of shares) {
    const weighted = total * row.points
    row.cents = weighted / 10000n
    row.remainder = Number(weighted % 10000n)
  }
  let remaining = total - shares.reduce((sum, row) => sum + row.cents, 0n)
  shares.sort((a, b) => b.remainder - a.remainder || a.index - b.index)
  for (const row of shares) {
    if (remaining === 0n) break
    row.cents++
    remaining--
  }
  return Object.fromEntries(shares.filter(row => row.points > 0n).map(row => [
    row.method, { percent: row.percent, cents: row.cents.toString() }
  ]))
}

function validDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const date = new Date(value)
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value
}

function today() {
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'America/Mexico_City'
  }).format(new Date())
}

async function transaction(work, begin = 'BEGIN') {
  const client = await pool.connect()
  try {
    await client.query(begin)
    const result = await work(client)
    await client.query('COMMIT')
    return result
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    client.release()
  }
}

async function getReport(client, start, duration) {
  const period = `
    s.cancelled_at IS NULL AND
    s.sold_on >= $1::date AND s.sold_on < $1::date + $2::interval`
  const params = [start, duration]

  const sales = await client.query(`
    SELECT s.id, s.sold_on::text AS date, p.model, p.flavor, s.units,
           s.unit_price, s.units * s.unit_price AS total,
           CASE WHEN s.payment_split IS NOT NULL THEN 'Mixto' ELSE s.payment_method END AS payment_method,
           s.payment_split, s.unit_cost,
           s.units * s.unit_cost AS cost_total,
           s.units * (s.unit_price - s.unit_cost) AS margin
    FROM panel_sales s
    JOIN panel_products p ON p.id = s.product_id
    WHERE ${period}
    ORDER BY s.sold_on DESC, s.id
  `, params)

  const ranking = await client.query(`
    SELECT min(p.model) AS model, min(p.flavor) AS flavor, sum(s.units)::int AS units
    FROM panel_sales s
    JOIN panel_products p ON p.id = s.product_id
    WHERE ${period}
    GROUP BY lower(p.model), lower(p.flavor)
    ORDER BY units DESC, model, flavor
  `, params)

  const balance = await client.query(`
    SELECT coalesce(sum(s.units * s.unit_price), 0) AS revenue,
           coalesce(sum(s.units * s.unit_cost), 0) AS recorded_cost,
           coalesce(sum(s.units * (s.unit_price - s.unit_cost)), 0) AS recorded_margin,
           count(*) FILTER (WHERE s.unit_cost IS NULL)::int AS missing_cost,
           coalesce(sum(s.units * s.unit_price)
             FILTER (WHERE s.unit_cost IS NULL), 0) AS revenue_without_cost
    FROM panel_sales s
    WHERE ${period}
  `, params)

  const payments = await client.query(`
    SELECT p.method, sum(p.amount) AS total
    FROM panel_sales s
    CROSS JOIN LATERAL (
      SELECT coalesce(s.payment_method, 'Sin registrar') AS method, s.units * s.unit_price AS amount
      WHERE s.payment_split IS NULL
      UNION ALL
      SELECT key, (value->>'cents')::numeric / 100
      FROM jsonb_each(s.payment_split)
    ) p
    WHERE ${period}
    GROUP BY p.method
    ORDER BY p.method
  `, params)

  const expenses = await client.query(`
    SELECT coalesce(sum(amount), 0) AS expenses
    FROM panel_daily_expenses
    WHERE spent_on >= $1::date AND spent_on < $1::date + $2::interval
  `, params)

  return {
    sales: sales.rows,
    ranking: ranking.rows,
    balance: { ...balance.rows[0], expenses: expenses.rows[0].expenses },
    payments: payments.rows
  }
}

async function getClosure(client, date, payments) {
  const result = await client.query(`
    SELECT cash, transfer, card, saved_at
    FROM panel_daily_closures WHERE closed_on = $1
  `, [date])
  const saved = result.rows[0]
  const recorded = new Map(payments.map(row => [row.method, row.total]))
  return {
    savedAt: saved?.saved_at ?? null,
    unclassified: recorded.get('Sin registrar') ?? '0.00',
    methods: closureFields.map(([method, key]) => ({
      method, key, expected: recorded.get(method) ?? '0.00',
      received: saved?.[key] ?? null
    }))
  }
}

async function sendExcel(res, file, report) {
  const workbook = new Excel.Workbook()
  const amount = value => value == null ? null : Number(value)
  const format = '#,##0.00'

  const sales = workbook.addWorksheet('Ventas')
  sales.columns = [
    { header: 'Fecha', width: 14 },
    { header: 'Modelo', width: 28 },
    { header: 'Sabor', width: 30 },
    { header: 'Unidades', width: 13 },
    { header: 'Precio unitario', width: 18, style: { numFmt: format } },
    { header: 'Importe', width: 18, style: { numFmt: format } },
    { header: 'Método de pago', width: 46 },
    ...['Inversión unitaria', 'Inversión de la venta', 'Ganancia antes de gastos'].map(header => ({
      header, width: 18, style: { numFmt: format }
    }))
  ]
  sales.addRows(report.sales.map(row => [
    row.date, row.model, row.flavor, row.units,
    amount(row.unit_price), amount(row.total), row.payment_split
      ? Object.entries(row.payment_split).map(([method, split]) => `${method} ${split.percent}%`).join(' / ')
      : row.payment_method ?? 'Sin registrar',
    amount(row.unit_cost), amount(row.cost_total), amount(row.margin)
  ]))

  const ranking = workbook.addWorksheet('Ranking')
  ranking.columns = [
    { header: 'Modelo', width: 28 },
    { header: 'Sabor', width: 30 },
    { header: 'Unidades vendidas', width: 22 }
  ]
  ranking.addRows(report.ranking.map(row => [row.model, row.flavor, row.units]))

  const balance = workbook.addWorksheet('Balance')
  balance.columns = [
    { header: 'Concepto', width: 45 },
    { header: 'Valor', width: 20 }
  ]
  const figures = report.balance
  balance.addRows([
    ['Ventas totales', amount(figures.revenue)],
    ['Inversión registrada', amount(figures.recorded_cost)],
    ['Ganancia antes de gastos', amount(figures.recorded_margin)],
    ['Ventas sin inversión registrada', figures.missing_cost],
    ['Importe de ventas sin inversión registrada', amount(figures.revenue_without_cost)],
    ['Gastos', amount(figures.expenses)],
    [figures.missing_cost ? 'Ganancia parcial después de gastos' : 'Ganancia después de gastos',
      amount(figures.recorded_margin) - amount(figures.expenses)]
  ])
  for (const row of [2, 3, 4, 6, 7, 8]) balance.getCell(row, 2).numFmt = format

  const payments = workbook.addWorksheet('Métodos de pago')
  payments.columns = [
    { header: 'Método', width: 24 },
    { header: 'Importe', width: 20, style: { numFmt: format } }
  ]
  const totals = new Map(report.payments.map(row => [row.method, amount(row.total)]))
  for (const method of [...paymentMethods, 'Sin registrar']) {
    payments.addRow([method, totals.get(method) ?? 0])
  }

  if (report.closure) {
    const closure = workbook.addWorksheet('Corte diario')
    closure.columns = [
      { header: 'Método', width: 26 },
      ...['Registrado', 'Recibido', 'Diferencia'].map(header => ({
        header, width: 18, style: { numFmt: format }
      }))
    ]
    for (const row of report.closure.methods) {
      const expected = amount(row.expected)
      const received = amount(row.received)
      closure.addRow([row.method, expected, received, received === null
        ? null : Math.round((received - expected) * 100) / 100])
    }
    closure.addRow(['Sin método registrado', amount(report.closure.unclassified)])
    closure.addRow(['Estado', report.closure.savedAt ? 'Guardado' : 'Pendiente'])
  }

  for (const sheet of workbook.worksheets) {
    sheet.views = [{ state: 'frozen', ySplit: 1 }]
    sheet.getRow(1).font = { bold: true }
  }

  const buffer = await workbook.xlsx.writeBuffer()
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
  res.setHeader('Content-Disposition', `attachment; filename="${file}.xlsx"`)
  return res.end(Buffer.from(buffer))
}

function getInventory(client, leadTime, date) {
  return client.query(`
            SELECT p.id, p.model, p.flavor, p.stock, p.order_quantity, m.unit_cost, m.retail_price,
                   coalesce(sum(s.units), 0)::int AS recent_units,
                   greatest(0, ceil(coalesce(sum(s.units), 0) * $1::numeric / 28)
                     - p.stock)::int AS suggested
            FROM panel_products p
            LEFT JOIN panel_sales s ON s.product_id = p.id AND s.cancelled_at IS NULL
              AND s.sold_on BETWEEN $2::date - 27 AND $2::date
            LEFT JOIN panel_model_costs m ON m.model_key = lower(btrim(p.model))
            GROUP BY p.id, m.unit_cost, m.retail_price
            ORDER BY suggested DESC, p.model, p.flavor
          `, [leadTime, date])
}

async function sendInventory(res, rows, date, leadTime) {
  const workbook = new Excel.Workbook()
  const sheet = workbook.addWorksheet('Inventario')
  sheet.columns = [
    { header: 'Fecha de consulta', width: 18 }, { header: 'Modelo', width: 36 },
    { header: 'Sabor', width: 32 }, { header: 'Stock', width: 12 },
    { header: 'Ventas en 28 días', width: 21 }, { header: 'Días de entrega', width: 19 },
    { header: 'Sugerencia', width: 15 }, { header: 'A pedir', width: 15 },
    { header: 'Inversión unitaria', width: 21, style: { numFmt: '#,##0.00' } },
    { header: 'Precio público', width: 18, style: { numFmt: '#,##0.00' } }
  ]
  const amount = value => value == null ? null : Number(value)
  sheet.addRows(rows.map(row => [
    date, row.model, row.flavor, row.stock, row.recent_units, leadTime,
    row.suggested, row.order_quantity ?? row.suggested,
    amount(row.unit_cost), amount(row.retail_price)
  ]))
  sheet.views = [{ state: 'frozen', ySplit: 1 }]
  sheet.getRow(1).font = { bold: true }
  sheet.autoFilter = 'A1:J1'

  const buffer = await workbook.xlsx.writeBuffer()
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
  res.setHeader('Content-Disposition', `attachment; filename="inventario-${date}.xlsx"`)
  return res.end(Buffer.from(buffer))
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  const password = process.env.PANEL_PASSWORD
  if (!password || !process.env.DATABASE_URL) {
    return res.status(503).json({ error: 'Faltan las variables del panel en Vercel.' })
  }

  const expected = 'Basic ' + Buffer.from('admin:' + password).toString('base64')
  if (!timingSafeEqual(hash(req.headers.authorization || ''), hash(expected))) {
    res.setHeader('WWW-Authenticate', 'Basic realm="Panel Rega", charset="UTF-8"')
    return res.status(401).json({ error: 'Acceso privado.' })
  }

  const { action, day, week, month, year, days } = req.query
  try {
    if (req.method === 'GET' && ['inventory', 'inventoryExcel'].includes(action)) {
      const leadTime = Number(days ?? 7)
      if (!integer(leadTime, 1, 90)) {
        return res.status(400).json({ error: 'El plazo debe ser de 1 a 90 días.' })
      }
      const date = today()
      const { rows } = await getInventory(pool, leadTime, date)
      if (action === 'inventoryExcel') return await sendInventory(res, rows, date, leadTime)
      return res.json({ products: rows })
    }

    if (req.method === 'GET' && ['overview', 'excel'].includes(action)) {
      const choices = [
        [day, day, '1 day', 'dia'],
        [week, week, '7 days', 'semana'],
        [month, `${month}-01`, '1 month', 'mes'],
        [year, `${year}-01-01`, '1 year', 'anio']
      ].filter(([value]) => value !== undefined)
      const [value, start, duration, label] = choices[0] || []
      if (choices.length !== 1 || typeof value !== 'string' || !validDate(start)
          || (week !== undefined && new Date(start).getUTCDay() !== 1)) {
        return res.status(400).json({ error: 'Selecciona un periodo válido para el reporte.' })
      }

      const leadTime = Number(days ?? 7)
      if (!integer(leadTime, 1, 90)) {
        return res.status(400).json({ error: 'El plazo debe ser de 1 a 90 días.' })
      }

      const report = await transaction(async client => {
        const data = await getReport(client, start, duration)
        if (day !== undefined) data.closure = await getClosure(client, start, data.payments)
        if (action === 'overview') {
          const products = await getInventory(client, leadTime, today())
          data.products = products.rows
        }
        return data
      }, 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')

      if (action === 'excel') return await sendExcel(res, `ventas-${label}-${value}`, report)
      return res.json(report)
    }

    if (req.method !== 'POST' || !req.headers['content-type']?.startsWith('application/json')) {
      return res.status(405).json({ error: 'Operación no disponible.' })
    }

    const {
      id, product, model, flavor, stock, quantity, date, units, price,
      cost, retailPrice, payment, expectedCost, percentages, paidAmounts, expense
    } = req.body || {}

    if (action === 'expense' && validDate(date) && date <= today() && closureAmount(expense)) {
      await pool.query(`
        INSERT INTO panel_daily_expenses (spent_on, amount) VALUES ($1, $2)
        ON CONFLICT (spent_on) DO UPDATE SET amount = excluded.amount
      `, [date, expense])
      return res.json({ ok: true })
    }

    if (action === 'closure') {
      const { cash, transfer, card } = req.body || {}
      if (!validDate(date) || date > today() || ![cash, transfer, card].every(closureAmount)) {
        return res.status(400).json({ error: 'Revisa la fecha y los tres importes recibidos.' })
      }
      await pool.query(`
        INSERT INTO panel_daily_closures (closed_on, cash, transfer, card)
        VALUES ($1, $2, $3, $4)
        ON CONFLICT (closed_on) DO UPDATE SET cash = excluded.cash,
          transfer = excluded.transfer, card = excluded.card, saved_at = now()
      `, [date, cash, transfer, card])
      return res.json({ ok: true })
    }

    if (action === 'product' && name(model) && name(flavor) && integer(stock, 0, 1000000)) {
      await pool.query(
        'INSERT INTO panel_products (model, flavor, stock) VALUES ($1, $2, $3)',
        [model.trim(), flavor.trim(), stock]
      )
      return res.status(201).json({ ok: true })
    }

    if (action === 'stock' && productId(product) && integer(stock, 0, 1000000)) {
      const result = await pool.query(
        'UPDATE panel_products SET stock = $2 WHERE id = $1', [product, stock]
      )
      return result.rowCount
        ? res.json({ ok: true })
        : res.status(404).json({ error: 'Producto no encontrado.' })
    }

    if (action === 'order' && productId(product)
        && (quantity === null || integer(quantity, 0, 1000000))) {
      const result = await pool.query(
        'UPDATE panel_products SET order_quantity = $2 WHERE id = $1', [product, quantity]
      )
      return result.rowCount
        ? res.json({ ok: true })
        : res.status(404).json({ error: 'Producto no encontrado.' })
    }

    if (action === 'cost' && productId(product) && money(cost)
        && (retailPrice === undefined || retailPrice === '' || money(retailPrice))) {
      const result = await pool.query(`
        INSERT INTO panel_model_costs (model_key, unit_cost, retail_price)
        SELECT lower(btrim(model)), $2::numeric, $3::numeric FROM panel_products WHERE id = $1
        ON CONFLICT (model_key) DO UPDATE
        SET unit_cost = excluded.unit_cost,
            retail_price = CASE WHEN $4::boolean THEN excluded.retail_price
                                ELSE panel_model_costs.retail_price END
      `, [product, cost, retailPrice || null, retailPrice !== undefined])
      return result.rowCount
        ? res.json({ ok: true })
        : res.status(404).json({ error: 'Modelo no encontrado.' })
    }

    if (action === 'cancel' && uuid(id)) {
      const result = await pool.query(`
        WITH cancelled AS (
          UPDATE panel_sales SET cancelled_at = now()
          WHERE id = $1 AND cancelled_at IS NULL
          RETURNING product_id, units
        )
        UPDATE panel_products p SET stock = p.stock + cancelled.units
        FROM cancelled WHERE p.id = cancelled.product_id
      `, [id])

      if (result.rowCount) return res.json({ ok: true })
      const existing = await pool.query('SELECT 1 FROM panel_sales WHERE id = $1', [id])
      return existing.rowCount
        ? res.json({ ok: true, alreadyCancelled: true })
        : res.status(404).json({ error: 'Venta no encontrada.' })
    }

    if (action === 'sale' && productId(product) && validDate(date) && date <= today()
        && integer(units, 1, 1000000) && money(price) && (paymentMethods.includes(payment) || payment === 'Mixto')
        && (expectedCost === null || money(expectedCost)) && uuid(id)) {
      const split = payment !== 'Mixto' ? null : paidAmounts === undefined
        ? splitPayment(price, units, percentages)
        : splitAmounts(price, units, paidAmounts)
      if (payment === 'Mixto' && !split) {
        return res.status(400).json({ error: 'Usa al menos dos métodos y confirma que los importes sumen el total de la venta.' })
      }
      const remainingStock = await transaction(async client => {
        const inserted = await client.query(`
          INSERT INTO panel_sales
            (id, sold_on, product_id, units, unit_price, unit_cost, payment_method, payment_split)
          SELECT $1, $2, p.id, $4, $5, m.unit_cost, $6, $8
          FROM panel_products p
          LEFT JOIN panel_model_costs m ON m.model_key = lower(btrim(p.model))
          WHERE p.id = $3 AND m.unit_cost IS NOT DISTINCT FROM $7::numeric
          ON CONFLICT (id) DO NOTHING RETURNING id
        `, [id, date, product, units, price, split ? null : payment, expectedCost, split ? JSON.stringify(split) : null])

        if (!inserted.rowCount) {
          const prior = await client.query('SELECT 1 FROM panel_sales WHERE id = $1', [id])
          if (!prior.rowCount) throw Object.assign(new Error(), { code: 'COST_CHANGED' })
          return
        }

        const updated = await client.query(`
          UPDATE panel_products SET stock = stock - $2
          WHERE id = $1 AND stock >= $2 RETURNING stock
        `, [product, units])
        if (!updated.rowCount) throw Object.assign(new Error(), { code: 'LOW_STOCK' })
        return updated.rows[0].stock
      })
      return res.status(201).json({ ok: true, remainingStock })
    }

    return res.status(400).json({ error: 'Revisa los datos ingresados.' })
  } catch (error) {
    if (error.code === 'COST_CHANGED') {
      return res.status(409).json({ error: 'Cambió el costo o el producto. Recarga el panel antes de guardar.' })
    }
    if (error.code === 'LOW_STOCK') {
      return res.status(409).json({ error: 'Las unidades superan el stock disponible.' })
    }
    if (error.code === '23505') {
      return res.status(409).json({ error: 'Ese modelo y sabor ya existen.' })
    }
    if (error.code === '23503') {
      return res.status(404).json({ error: 'Producto no encontrado.' })
    }
    console.error('Error del panel', error.code || error.name)
    return res.status(500).json({ error: 'No se pudo completar la operación.' })
  }
}
