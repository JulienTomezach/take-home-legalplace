-- Finding the candidates joins each transaction to the invoices of the same
-- company with the same total. Without an index on that total, Postgres may
-- compare every transaction with every invoice: on the seed, right after a
-- reset (no statistics yet), that query took 17.7 s. With this index it takes
-- 0.16 s, whatever the statistics.
--
-- The expression must be written exactly as in the query
-- (tax_free_total + vat_amount) for Postgres to use the index.
create index buying_invoice_company_total_idx
  on buying_invoice (company_id, (tax_free_total + vat_amount));
