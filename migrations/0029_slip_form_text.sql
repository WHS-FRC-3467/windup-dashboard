-- Pre-filled permission form (src/slips/form.ts): an admin's wording for the form's
-- "description of this activity and transportation" box. NULL = built from the calendar and Transport.
ALTER TABLE events ADD COLUMN slip_form_text TEXT;
