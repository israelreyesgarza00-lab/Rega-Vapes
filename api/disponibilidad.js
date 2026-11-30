const { Pool } = require('pg')

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 2,
  connectionTimeoutMillis: 5000,
  statement_timeout: 5000
})

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET')
    return res.status(405).json({ error: 'Método no permitido.' })
  }
  if (!process.env.DATABASE_URL) {
    return res.status(503).json({ error: 'Disponibilidad no accesible.' })
  }

  try {
    const { rows } = await pool.query(
      'SELECT model, flavor FROM panel_products WHERE stock > 0'
    )
    return res.json({ disponibles: rows })
  } catch (error) {
    console.error('Error al consultar disponibilidad', error.code || error.name)
    return res.status(503).json({ error: 'Disponibilidad no accesible.' })
  }
}
