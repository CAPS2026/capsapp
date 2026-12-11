-- A heartworm chart line can be recorded as "checked chart, none due today".
alter table medication_dose drop constraint if exists medication_dose_status_check;
alter table medication_dose
  add constraint medication_dose_status_check
  check (status in ('given', 'not_given', 'none_due'));
