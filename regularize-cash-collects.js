/**
 * Script de regularización para retiros en efectivo:
 * 1. Identifica transacciones de retiros en efectivo sin nombre o con nombre incompleto.
 *    - Específicamente el caso de Geovana Bautista (-S/ 550.00 del 23/11/2026).
 *    - Otros usuarios que hayan solicitado retiros en efectivo.
 * 2. Asigna name: 'collect-cash' a la transacción existente para que aparezca "Retiro en efectivo" en Movimientos.
 * 3. Crea el registro correspondiente en la colección `collects` con estado 'pending' (o el estado real),
 *    modalidad en efectivo (cash: false), monto y oficina.
 * 4. NO descuenta saldo ni crea transacciones de salida duplicadas.
 * 5. Es 100% IDEMPOTENTE (si ya existe el collect para la transacción, no lo duplica).
 */

require('dotenv').config()

const prod = ['-p', '--p', '--prod']
const args = process.argv.slice(2)

const URL  = prod.includes(args[0]) ? process.env.DB_URL_PROD  : (process.env.DB_URL || process.env.DB_URL_DEV)
const name = prod.includes(args[0]) ? process.env.DB_NAME_PROD : (process.env.DB_NAME || process.env.DB_NAME_DEV)

const { MongoClient } = require('mongodb')

function rand() {
  return Math.random().toString(36).substr(2)
}

async function regularize() {
  if (!URL || !name) {
    console.error('Error: Faltan variables de entorno DB_URL / DB_NAME (o DB_URL_PROD / DB_NAME_PROD).')
    process.exit(1)
  }

  const client = new MongoClient(URL, { useUnifiedTopology: true })
  await client.connect()
  const db = client.db(name)

  console.log(`Conectado a la base de datos: ${name}`)

  const usersCol = db.collection('users')
  const transactionsCol = db.collection('transactions')
  const collectsCol = db.collection('collects')

  // 1. Buscar a Geovana Bautista
  const geovanaUsers = await usersCol.find({
    $or: [
      { name: { $regex: /geovana/i } },
      { lastName: { $regex: /bautista/i } }
    ]
  }).toArray()

  console.log(`Usuarios encontrados con nombre o apellido Geovana/Bautista: ${geovanaUsers.length}`)
  const geovanaIds = geovanaUsers.map(u => u.id)

  // 2. Buscar transacciones sospechosas de retiros
  // Criterios:
  // a) Transacciones de salida (type: 'out') sin name o con name vacío / null / 'collect' / 'collect-cash'
  // b) O descripciones que indiquen retiro / efectivo
  const candidateTransactions = await transactionsCol.find({
    type: 'out',
    $or: [
      { name: { $in: [null, '', 'collect', 'collect-cash', 'Retiro en efectivo'] } },
      { name: { $exists: false } },
      { desc: { $regex: /retiro|efectivo/i } },
      { collectId: { $exists: true } },
      { user_id: { $in: geovanaIds } }
    ]
  }).toArray()

  console.log(`Total de transacciones de salida candidatas a revisar: ${candidateTransactions.length}`)

  let regularizedCount = 0

  for (const tx of candidateTransactions) {
    const isGeovana = geovanaIds.includes(tx.user_id)
    const is550 = tx.value === 550 || Math.abs(tx.value - 550) < 0.01

    // Verificar si ya tiene collect asociado
    let collectDoc = null
    if (tx.collectId) {
      collectDoc = await collectsCol.findOne({ id: tx.collectId })
    }
    if (!collectDoc) {
      // Buscar por userId, monto aproximado y fecha cercana (+- 2 días)
      const txDate = new Date(tx.date)
      const minDate = new Date(txDate.getTime() - 2 * 24 * 60 * 60 * 1000)
      const maxDate = new Date(txDate.getTime() + 2 * 24 * 60 * 60 * 1000)

      collectDoc = await collectsCol.findOne({
        userId: tx.user_id,
        amount: tx.value,
        date: { $gte: minDate, $lte: maxDate }
      })
    }

    const isNamelessOrCash = !tx.name || tx.name === '' || tx.name === 'collect' || tx.name === 'collect-cash'

    // Si es Geovana (especialmente -S/ 550.00 del 23/11/2026) o una transacción sin collect registrado:
    if ((isGeovana && is550) || (!collectDoc && (!tx.name || (tx.desc && /efectivo/i.test(tx.desc))))) {
      console.log(`\n-> Procesando transacción: ${tx._id} | User: ${tx.user_id} | Monto: ${tx.value} | Fecha: ${tx.date} | Name: "${tx.name}"`)

      // A. Asegurar nombre en la transacción
      const targetName = 'collect-cash'
      if (tx.name !== targetName) {
        await transactionsCol.updateOne(
          { _id: tx._id },
          { $set: { name: targetName } }
        )
        console.log(`   [OK] Transacción actualizada con name: '${targetName}'`)
      }

      // B. Asegurar documento en collects
      if (!collectDoc) {
        const collectId = tx.collectId || rand()
        const newCollect = {
          date: tx.date || new Date(),
          id: collectId,
          userId: tx.user_id,
          cash: false, // Modalidad: Retiro en efectivo
          bank: null,
          account: null,
          account_type: null,
          amount: tx.value,
          desc: tx.desc || 'Retiro en efectivo',
          office: 'central', // Oficina por defecto para retiros en efectivo
          status: 'pending', // Pendiente de aprobar
        }

        await collectsCol.insertOne(newCollect)
        console.log(`   [OK] Collect creado con ID: ${collectId} y status: 'pending' (Retiro en efectivo)`)

        // Vincular collectId a la transacción si no lo tenía
        if (!tx.collectId) {
          await transactionsCol.updateOne(
            { _id: tx._id },
            { $set: { collectId: collectId } }
          )
        }

        regularizedCount++
      } else {
        console.log(`   [INFO] Collect ya existente (${collectDoc.id}), asegurando modalidad y estado...`)
        // Si ya existía pero tenía datos incompletos
        await collectsCol.updateOne(
          { _id: collectDoc._id },
          {
            $set: {
              cash: false,
              office: collectDoc.office || 'central'
            }
          }
        )
      }
    }
  }

  console.log(`\nProceso completado. Registros regularizados: ${regularizedCount}`)
  await client.close()
}

regularize().catch(err => {
  console.error('Error durante la regularización:', err)
  process.exit(1)
})
