/// <reference path="../pb_data/types.d.ts" />

migrate((app) => {
  const collection = app.findCollectionByNameOrId("pbc_3306545694");
  collection.deleteRule = "@request.auth.role = 'admin' || @request.auth.role = 'reception'";
  return app.save(collection);
}, (app) => {
  const collection = app.findCollectionByNameOrId("pbc_3306545694");
  collection.deleteRule = "";
  return app.save(collection);
});
