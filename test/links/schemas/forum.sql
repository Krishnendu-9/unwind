create table members (
  id int primary key,
  display_name text not null,
  email text not null,
  reputation int not null
);

create table topics (
  id int primary key,
  member_id int not null references members (id),
  title text not null,
  pinned_position int,
  reply_count int not null,
  created_at timestamptz not null
);

create table replies (
  id int primary key,
  topic_id int not null references topics (id),
  member_id int references members (id),
  author_name text not null,
  body text not null,
  like_count int not null,
  created_at timestamptz not null
);
