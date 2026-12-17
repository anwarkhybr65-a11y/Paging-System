/// <reference path="../pb_data/types.d.ts" />

migrate((app) => {
  const collection = app.findCollectionByNameOrId("pbc_3306545694");
  const indexes = new Set(collection.indexes || []);
  indexes.add("CREATE INDEX `idx_tickets_created` ON `tickets` (`created`)");
  indexes.add("CREATE INDEX `idx_tickets_called` ON `tickets` (`called_at`)");
  indexes.add("CREATE INDEX `idx_tickets_clinic_created` ON `tickets` (`clinic_id`, `created`)");
  collection.indexes = Array.from(indexes);
  return app.save(collection);
}, (app) => {
  const collection = app.findCollectionByNameOrId("pbc_3306545694");
  collection.indexes = (collection.indexes || []).filter((index) => !String(index).includes("idx_tickets_"));
  return app.save(collection);
});
