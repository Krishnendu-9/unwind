create table employees (
  id int primary key,
  name text not null,
  job_title text not null,
  pay_rate numeric(10, 2) not null,
  leave_days_left numeric(4, 1) not null
);

create table job_openings (
  id int primary key,
  job_title text not null,
  pay_rate numeric(10, 2) not null,
  closes_on date
);

create table projects (
  id int primary key,
  name text not null,
  billing_rate numeric(10, 2) not null,
  budget numeric(12, 2) not null
);

create table timesheets (
  id int primary key,
  employee_id int not null references employees (id),
  project_id int not null references projects (id),
  worked_on date not null,
  hours numeric(4, 2) not null,
  pay_rate numeric(10, 2) not null,
  billing_rate numeric(10, 2) not null
);

create table payslips (
  id int primary key,
  employee_id int not null references employees (id),
  month date not null,
  gross numeric(10, 2) not null,
  tax numeric(10, 2) not null,
  net numeric(10, 2) not null
);
