create table venues (
  id int primary key,
  name text not null,
  address text not null,
  capacity int not null
);

create table events (
  id int primary key,
  venue_id int not null references venues (id),
  title text not null,
  starts_at timestamptz not null,
  ticket_price numeric(10, 2) not null,
  seats_left int not null
);

create table tickets (
  id int primary key,
  event_id int not null references events (id),
  buyer_email text not null,
  seat text,
  price_paid numeric(10, 2) not null
);

create table vouchers (
  id int primary key,
  code text not null unique,
  value numeric(10, 2) not null,
  remaining_value numeric(10, 2) not null
);

create table voucher_uses (
  id int primary key,
  voucher_id int not null references vouchers (id),
  ticket_id int not null references tickets (id),
  amount numeric(10, 2) not null
);
