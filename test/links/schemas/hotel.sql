create table room_types (
  id int primary key,
  name text not null,
  beds int not null,
  price_per_night numeric(10, 2) not null
);

create table rooms (
  id int primary key,
  room_type_id int not null references room_types (id),
  number text not null,
  floor int not null
);

create table guests (
  id int primary key,
  full_name text not null,
  phone text,
  loyalty_points int not null
);

create table extras (
  id int primary key,
  name text not null,
  price numeric(10, 2) not null
);

create table parking_spaces (
  id int primary key,
  label text not null,
  price numeric(10, 2) not null
);

create table bookings (
  id int primary key,
  guest_id int not null references guests (id),
  room_type_id int not null references room_types (id),
  arrives_on date not null,
  leaves_on date not null,
  nights int generated always as (leaves_on - arrives_on) stored,
  price_per_night numeric(10, 2) not null
);

create table booking_extras (
  id int primary key,
  booking_id int not null references bookings (id),
  extra_id int not null references extras (id),
  quantity int not null,
  price numeric(10, 2) not null
);
