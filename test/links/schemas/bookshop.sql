create table authors (
  id int primary key,
  name text not null
);

create table books (
  id int primary key,
  author_id int not null references authors (id),
  title text not null,
  price numeric(10, 2) not null,
  copies_in_stock int not null
);

create table customers (
  id int primary key,
  name text not null,
  email text not null,
  address text not null
);

create table orders (
  id int primary key,
  customer_id int not null references customers (id),
  placed_at timestamptz not null,
  delivery_address text not null,
  total numeric(10, 2) not null
);

create table order_items (
  id int primary key,
  order_id int not null references orders (id),
  book_id int not null references books (id),
  quantity int not null,
  unit_price numeric(10, 2) not null,
  line_total numeric(10, 2) not null
);
