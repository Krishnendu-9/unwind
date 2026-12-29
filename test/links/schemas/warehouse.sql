create table suppliers (
  id int primary key,
  name text not null,
  email text not null,
  payment_days int not null
);

create table parts (
  id int primary key,
  supplier_id int not null references suppliers (id),
  name text not null,
  cost numeric(10, 2) not null,
  quantity_on_hand int not null,
  reorder_level int not null
);

create table purchase_orders (
  id int primary key,
  supplier_id int not null references suppliers (id),
  ordered_on date not null,
  payment_days int not null
);

create table purchase_order_lines (
  id int primary key,
  purchase_order_id int not null references purchase_orders (id),
  part_id int not null references parts (id),
  quantity int not null,
  cost numeric(10, 2) not null
);

create table stock_takes (
  id int primary key,
  part_id int not null references parts (id),
  counted_on date not null,
  quantity_counted int not null
);
