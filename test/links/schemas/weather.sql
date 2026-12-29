create table stations (
  id int primary key,
  name text not null,
  latitude numeric(8, 5) not null,
  longitude numeric(8, 5) not null,
  height_m numeric(6, 1) not null
);

create table sensors (
  id int primary key,
  station_id int not null references stations (id),
  name text not null,
  unit text not null,
  height_m numeric(6, 1) not null,
  installed_on date not null
);

create table readings (
  id int primary key,
  sensor_id int not null references sensors (id),
  measured_at timestamptz not null,
  value numeric(10, 3) not null
);

create table daily_summaries (
  id int primary key,
  sensor_id int not null references sensors (id),
  day date not null,
  highest numeric(10, 3) not null,
  lowest numeric(10, 3) not null,
  average numeric(10, 3) not null
);
