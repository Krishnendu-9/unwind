-- A made-up wholesale company. It has what the demo shop doesn't: keys of two columns, tables that
-- point to themselves, prices of their own for some customers, and totals that are calculated.
create table regions (
  id int primary key,
  name text not null unique,
  tax_rate numeric(5, 4) not null check (tax_rate >= 0)
);

create table staff (
  id int primary key,
  name text not null,
  region_id int not null references regions (id),
  manager_id int references staff (id) on delete set null
);

create table suppliers (
  id int primary key,
  name text not null,
  lead_days int not null
);

create table categories (
  id int primary key,
  name text not null,
  parent_id int references categories (id)
);

create table items (
  id int primary key,
  category_id int not null references categories (id),
  supplier_id int not null references suppliers (id),
  name text not null,
  cost numeric(12, 2) not null check (cost >= 0),
  price numeric(12, 2) not null check (price >= 0),
  active boolean not null default true,
  updated_at timestamptz not null default now()
);

create table warehouses (
  id int primary key,
  region_id int not null references regions (id),
  name text not null
);

create table stock_levels (
  item_id int not null references items (id),
  warehouse_id int not null references warehouses (id),
  on_hand int not null check (on_hand >= 0),
  reserved int not null default 0 check (reserved >= 0),
  primary key (item_id, warehouse_id)
);

create table price_lists (
  id int primary key,
  name text not null
);

-- A price that only the customers with this list get.
create table price_list_items (
  price_list_id int not null references price_lists (id) on delete cascade,
  item_id int not null references items (id),
  price numeric(12, 2) not null,
  primary key (price_list_id, item_id)
);

create table customers (
  id int primary key,
  email text not null unique,
  region_id int not null references regions (id),
  account_manager_id int references staff (id) on delete set null,
  price_list_id int references price_lists (id) on delete set null,
  payment_days int not null default 30,
  credit_limit numeric(12, 2) not null,
  balance numeric(12, 2) not null default 0,
  blocked boolean not null default false
);

create table addresses (
  id int primary key,
  customer_id int not null references customers (id) on delete cascade,
  city text not null
);

create table sales_orders (
  id int primary key,
  customer_id int not null references customers (id),
  region_id int not null references regions (id),
  status text not null default 'open',
  payment_days int not null,
  tax_rate numeric(5, 4) not null
);

create table sales_order_lines (
  order_id int not null references sales_orders (id) on delete cascade,
  line_no int not null,
  item_id int not null references items (id),
  warehouse_id int not null references warehouses (id),
  quantity int not null,
  unit_price numeric(12, 2) not null,
  unit_cost numeric(12, 2) not null,
  primary key (order_id, line_no)
);

create table shipments (
  id int primary key,
  order_id int not null unique references sales_orders (id),
  carrier text not null
);

create table invoices (
  id int primary key,
  order_id int not null unique references sales_orders (id),
  total numeric(12, 2) not null,
  paid numeric(12, 2) not null default 0
);

create table payments (
  id int primary key,
  invoice_id int not null references invoices (id),
  amount numeric(12, 2) not null
);

create table purchase_orders (
  id int primary key,
  supplier_id int not null references suppliers (id),
  warehouse_id int not null references warehouses (id),
  status text not null default 'open'
);

create table purchase_order_lines (
  purchase_order_id int not null references purchase_orders (id) on delete cascade,
  line_no int not null,
  item_id int not null references items (id),
  quantity int not null,
  unit_cost numeric(12, 2) not null,
  primary key (purchase_order_id, line_no)
);
