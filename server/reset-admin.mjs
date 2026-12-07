import crypto from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { buildDatabaseUrlFromEnv, createPgPool } from './pg.mjs'

function hashPasswordLocal(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex')
  return { hash, salt }
}

async function main() {
  const nextPassword = String(process.env.ADMIN_NEW_PASSWORD || process.argv[2] || '').trim()
  if (nextPassword.length < 12) {
    console.error('Использование: ADMIN_NEW_PASSWORD="<новый_пароль_от_12_символов>" node server/reset-admin.mjs')
    process.exit(1)
  }
  const conn = buildDatabaseUrlFromEnv({ migrator: false }) || buildDatabaseUrlFromEnv({ migrator: true })
  if (!conn) {
    console.error('Не задана строка подключения к PostgreSQL (DATABASE_URL)')
    process.exit(1)
  }
  const pool = await createPgPool(conn, { max: 2 })
  try {
    const { hash, salt } = hashPasswordLocal(nextPassword)
    await pool.query(
      `INSERT INTO admin_accounts (id, password_hash, password_salt, created_at, updated_at)
       VALUES (1, $1, $2, NOW(), NOW())
       ON CONFLICT (id) DO UPDATE SET
         password_hash = EXCLUDED.password_hash,
         password_salt = EXCLUDED.password_salt,
         updated_at = NOW()`,
      [hash, salt],
    )
    console.log('Пароль администратора успешно обновлён в базе данных.')
  } finally {
    await pool.end()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error('Ошибка сброса пароля администратора:', err instanceof Error ? err.message : err)
    process.exit(1)
  })
}
