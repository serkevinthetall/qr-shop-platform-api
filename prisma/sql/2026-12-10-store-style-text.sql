-- storeStyleJson was MySQL VARCHAR(191) and truncated mid-JSON ("website":{…),
-- so Catalog grid/list never persisted. Expand to TEXT.
ALTER TABLE `Shop`
  MODIFY COLUMN `storeStyleJson` TEXT NOT NULL,
  MODIFY COLUMN `openingHoursJson` TEXT NOT NULL,
  MODIFY COLUMN `aboutText` TEXT NULL;
