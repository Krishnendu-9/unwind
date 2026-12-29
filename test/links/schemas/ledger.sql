create table cust (
  cust_no int primary key,
  nm text not null,
  disc_pct numeric(5, 2) not null
);

create table art (
  art_no int primary key,
  descr text not null,
  prc numeric(10, 2) not null,
  qty int not null
);

create table inv_hd (
  inv_no int primary key,
  cust_no int not null,
  inv_dt date not null,
  disc_pct numeric(5, 2) not null,
  tot numeric(12, 2) not null
);

create table inv_ln (
  ln_no int primary key,
  inv_no int not null,
  art_no int not null,
  descr text not null,
  qty int not null,
  prc numeric(10, 2) not null
);
