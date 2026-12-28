// Sets up a made-up shop with one mistake in it, for a person to undo on the web page.
// `node demo/mistake.js` starts afresh, and `node demo/mistake.js check` says how it went.
import { readFile } from 'node:fs/promises';
import process from 'node:process';
import { URL } from 'node:url';
import { install, runAction, track } from '@unwind/core';
import pg from 'pg';

// Always the development database from docker-compose.yml. The demo has a database of its own in
// it, which is deleted and made again, so no other address can be given.
const SERVER = 'postgres://unwind:unwind_local_dev@127.0.0.1:54316';
const NAME = 'unwind_demo';

const say = (text) => process.stdout.write(`${text}\n`);

async function start() {
  const admin = new pg.Client({ connectionString: `${SERVER}/unwind` });
  await admin.connect();
  await admin.query(`drop database if exists ${NAME} with (force)`);
  await admin.query(`create database ${NAME}`);
  await admin.end();

  const pool = new pg.Pool({ connectionString: `${SERVER}/${NAME}` });
  const read = (file) => readFile(new URL(file, import.meta.url), 'utf8');
  await pool.query(await read('schema.sql'));
  await install(pool);
  for (const table of ['products', 'customers', 'orders']) {
    await track(pool, table);
  }
  await pool.query(await read('rules.sql'));

  const act = (actor, label, sql) => runAction(pool, { actor, label }, (tx) => tx.query(sql));
  const order = (customer, product) =>
    act(
      'shop',
      'Place an order',
      `insert into orders (customer_id, product_id, unit_price)
       select ${customer}, id, price from products where id = ${product};
       update products set stock = stock - 1 where id = ${product};`,
    );
  await act(
    'priya',
    'Add the first products',
    `insert into products (name, category, price, stock) values
       ('Red shoe', 'shoes', 40, 25), ('Blue shoe', 'shoes', 45, 12), ('Hiking boot', 'shoes', 90, 8),
       ('Sandal', 'shoes', 20, 40), ('Straw hat', 'hats', 15, 30), ('Wool scarf', 'scarves', 18, 22)`,
  );
  await act(
    'shop',
    'New customers',
    `insert into customers (email) values
       ('asha@example.test'), ('ben@example.test'), ('chen@example.test'), ('dana@example.test')`,
  );
  await order(1, 5);
  await order(2, 1);

  await act(
    'rahul',
    'Change price of shoes',
    `update products set price = price * 10 where category = 'shoes'`,
  );

  await act(
    'priya',
    'Describe the red shoe',
    `update products set description = 'Soft leather' where id = 1`,
  );
  await order(3, 1);
  await order(4, 6);
  await act('priya', 'New price for the blue shoe', 'update products set price = 42 where id = 2');
  await order(2, 4);
  await act('priya', 'New price for the hat', 'update products set price = 16 where id = 5');
  await order(1, 1);
  await pool.end();

  say('The demo shop is ready, and it has one mistake in it.');
  say('Start the page in PowerShell:');
  say(`  $env:DATABASE_URL = '${SERVER}/${NAME}'`);
  say('  $env:UNWIND_ADMIN_TOKEN = node -p "crypto.randomUUID()"');
  say('  $env:UNWIND_ADMIN_TOKEN');
  say('  npx unwind serve');
}

/** What the shop should look like after the task in demo/README.md. */
const EXPECTED = {
  products: [
    'Red shoe 40.00, 22 left, Soft leather',
    'Blue shoe 42.00, 12 left, ',
    'Hiking boot 90.00, 8 left, ',
    'Sandal 20.00, 39 left, ',
    'Straw hat 16.00, 29 left, ',
    'Wool scarf 18.00, 21 left, ',
  ],
  orders: ['1: 15.00', '2: 40.00', '3: 40.00', '4: 18.00', '5: 20.00', '6: 40.00'],
};

async function check() {
  const pool = new pg.Pool({ connectionString: `${SERVER}/${NAME}` });
  const { rows } = await pool.query(`
    select (select json_agg(name || ' ' || price || ', ' || stock || ' left, ' || description order by id)
            from products) as products,
           (select json_agg(id || ': ' || unit_price order by id) from orders) as orders`);
  await pool.end();
  const wrong = Object.entries(EXPECTED).flatMap(([table, lines]) =>
    lines.flatMap((line, n) =>
      rows[0][table][n] === line ? [] : [`  ${table}: ${rows[0][table][n]}   should be: ${line}`],
    ),
  );
  say(wrong.length === 0 ? 'Everything is right.' : ['Not right yet:', ...wrong].join('\n'));
}

await (process.argv[2] === 'check' ? check() : start());
