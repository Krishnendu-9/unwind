create table customers (
  id int primary key,
  name text not null,
  address text not null
);

create table account_types (
  id int primary key,
  name text not null,
  interest_rate numeric(5, 3) not null,
  monthly_fee numeric(10, 2) not null
);

create table accounts (
  id int primary key,
  customer_id int not null references customers (id),
  account_type_id int not null references account_types (id),
  iban text not null unique,
  interest_rate numeric(5, 3) not null,
  balance numeric(14, 2) not null,
  opened_on date not null
);

create table transfers (
  id int primary key,
  from_account_id int not null references accounts (id),
  to_account_id int not null references accounts (id),
  from_iban text not null,
  to_iban text not null,
  amount numeric(14, 2) not null,
  reference text,
  made_at timestamptz not null
);

create table savings_goals (
  id int primary key,
  account_id int not null references accounts (id),
  name text not null,
  target_amount numeric(14, 2) not null
);
