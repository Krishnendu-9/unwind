-- A made-up shop.
create table products (
  id int generated always as identity primary key,
  name text not null,
  category text not null,
  description text not null default '',
  price numeric(12, 2) not null check (price >= 0),
  stock int not null default 0,
  updated_at timestamptz not null default now()
);

create table customers (
  id int generated always as identity primary key,
  email text not null unique,
  welcome_sent_at timestamptz
);

create table orders (
  id int generated always as identity primary key,
  customer_id int not null references customers (id) on delete cascade,
  product_id int not null references products (id),
  quantity int not null default 1,
  unit_price numeric(12, 2) not null
);
