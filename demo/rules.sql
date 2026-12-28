-- What the database can't know about the shop. Run this after tracking the three tables.
select unwind.add_rule('counter', 'products', 'stock');
select unwind.add_rule('copy', 'orders', 'unit_price', 'products', 'price');
select unwind.add_rule('ignore', 'products', 'updated_at');
select unwind.add_rule('external', 'customers', 'welcome_sent_at');
