create table patients (
  id int primary key,
  full_name text not null,
  date_of_birth date not null,
  insurance_number text not null
);

create table doctors (
  id int primary key,
  full_name text not null,
  consultation_fee numeric(10, 2) not null
);

create table treatments (
  id int primary key,
  name text not null,
  price numeric(10, 2) not null
);

create table appointments (
  id int primary key,
  patient_id int not null references patients (id),
  doctor_id int not null references doctors (id),
  starts_at timestamptz not null,
  fee numeric(10, 2) not null,
  notes text
);

create table appointment_treatments (
  id int primary key,
  appointment_id int not null references appointments (id),
  treatment_id int not null references treatments (id),
  price numeric(10, 2) not null
);

create table invoices (
  id int primary key,
  patient_id int not null references patients (id),
  insurance_number text not null,
  issued_on date not null,
  amount numeric(10, 2) not null
);
