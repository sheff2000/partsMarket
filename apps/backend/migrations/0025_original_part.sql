-- The owner is the aftermarket part. One verified statement serves both cards.
ALTER TABLE relations.claims DROP CONSTRAINT claims_kind_check;
ALTER TABLE relations.claims ADD CONSTRAINT claims_kind_check CHECK(kind IN
  ('original','replaced_by','replaces','alternative','pair','hardware','required_with',
   'optional_with','same_assembly','service_kit','repair_related'));
