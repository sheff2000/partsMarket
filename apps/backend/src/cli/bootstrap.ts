import { createInterface, emitKeypressEvents } from 'node:readline';
import { stdin, stdout } from 'node:process';
import { pathToFileURL } from 'node:url';
import type pg from 'pg';
import { createClient } from '../db/client.js';
import { hashPassword } from '../password.js';

type OwnerInput = { login: string; displayName: string; password: string };

export async function bootstrapOwner(client: pg.Client, input: OwnerInput): Promise<void> {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.@+-]{2,99}$/.test(input.login)) {
    throw new Error('Логин: 3–100 символов, латиница, цифры и _.@+-; первый символ — буква или цифра.');
  }
  if (!input.displayName.trim() || input.displayName.length > 200) {
    throw new Error('Имя: от 1 до 200 символов.');
  }
  const passwordHash = await hashPassword(input.password);
  await client.query('BEGIN');
  try {
    // All service-side owner membership/status changes use this same lock.
    await client.query('SELECT pg_advisory_xact_lock(742001, 2)');
    const existing = await client.query(`SELECT 1 FROM staff.user_groups ug
      JOIN staff.groups g ON g.id = ug.group_id WHERE g.code = 'super_admin' LIMIT 1`);
    if (existing.rowCount) {
      throw new Error('Первый суперадминистратор уже создан. Используйте управление пользователями в админке.');
    }
    const user = await client.query<{ id: string }>(
      `INSERT INTO staff.users (login, display_name, password_hash)
       VALUES ($1, $2, $3) RETURNING id`, [input.login, input.displayName.trim(), passwordHash],
    );
    const id = user.rows[0]!.id;
    const membership = await client.query(`INSERT INTO staff.user_groups (user_id, group_id, assigned_by)
      SELECT $1, id, $1 FROM staff.groups WHERE code = 'super_admin' AND is_system`, [id]);
    if (membership.rowCount !== 1) throw new Error('Системная группа не найдена. Сначала выполните миграции.');
    await client.query(`INSERT INTO staff.audit_events
      (actor_user_id, event_code, outcome, resource_type, resource_id)
      VALUES ($1::uuid, 'staff.bootstrap', 'success', 'staff.user', $1::text)`, [id]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

function ask(question: string): Promise<string> {
  const rl = createInterface({ input: stdin, output: stdout });
  return new Promise((resolve, reject) => {
    rl.once('SIGINT', () => { rl.close(); reject(new Error('Ввод отменён.')); });
    rl.question(question, (answer) => { rl.close(); resolve(answer); });
  });
}

function askPassword(question: string): Promise<string> {
  stdout.write(question);
  emitKeypressEvents(stdin);
  stdin.setRawMode(true);
  stdin.resume();
  return new Promise((resolve, reject) => {
    let value = '';
    const done = (error?: Error) => {
      stdin.removeListener('keypress', keypress);
      stdin.setRawMode(false);
      stdin.pause();
      stdout.write('\n');
      if (error) reject(error); else resolve(value);
    };
    const keypress = (text: string | undefined, key: { name?: string; ctrl?: boolean; meta?: boolean }) => {
      if (key.ctrl && key.name === 'c') return done(new Error('Ввод отменён.'));
      if (key.name === 'return' || key.name === 'enter') return done();
      if (key.name === 'backspace') { value = [...value].slice(0, -1).join(''); return; }
      if (text && !key.ctrl && !key.meta && !/[\x00-\x1f\x7f]/.test(text)) {
        if (value.length + text.length > 128) return done(new Error('Пароль не должен превышать 128 символов.'));
        value += text;
      }
    };
    stdin.on('keypress', keypress);
  });
}

async function main(): Promise<void> {
  if (!stdin.isTTY || !stdout.isTTY) {
    throw new Error('Запустите команду в интерактивном терминале. Пароль вводится скрыто, без аргументов и переменных окружения.');
  }
  console.log('Создание первого владельца partsMarket. Пароль не отображается и не сохраняется в открытом виде.');
  const login = (await ask('Логин: ')).trim();
  const displayName = (await ask('Имя: ')).trim();
  const password = await askPassword('Пароль (12–128 символов): ');
  const repeated = await askPassword('Повторите пароль: ');
  if (password !== repeated) throw new Error('Пароли не совпадают.');
  const client = createClient();
  try {
    await client.connect();
    await bootstrapOwner(client, { login, displayName, password });
    console.log('Владелец создан. Откройте /admin/ и войдите с выбранным паролем.');
  } finally {
    await client.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    const safe = error instanceof Error && !('code' in error);
    console.error(safe ? error.message : 'Создание владельца не выполнено. Проверьте подключение, миграции и уникальность логина.');
    process.exitCode = 1;
  });
}
