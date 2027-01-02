-- To find what one person did without reading what everyone else did.
create index on unwind.action (actor, id) where actor is not null;
