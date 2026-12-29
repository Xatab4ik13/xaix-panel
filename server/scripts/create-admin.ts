import bcrypt from "bcryptjs";
import pg from "pg";

const [login, password] = process.argv.slice(2);
if (!login || !password) {
  console.error("Использование: npm run create-admin -- <логин> <пароль>");
  process.exit(1);
}
const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();
const hash = await bcrypt.hash(password, 12);
await client.query(
  "insert into moderators(login, password_hash, role) values ($1, $2, 'owner') on conflict (login) do update set password_hash = excluded.password_hash",
  [login, hash],
);
await client.end();
console.log(`Владелец ${login} создан`);
