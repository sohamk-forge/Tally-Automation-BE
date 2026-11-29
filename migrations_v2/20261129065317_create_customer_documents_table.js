
export async function up(knex) {
  await knex.schema.withSchema("app_test").createTable("customer_documents", (table) => {
    table.increments("id");

    table.integer("company_id")
      .notNullable()
      .references("id")
      .inTable("app_test.companies");

    table.integer("customer_id").nullable();

    table.foreign(["company_id", "customer_id"])
      .references(["company_id", "id"])
      .inTable("app_test.customers");

    table.text("type").notNullable();

    table.text("storage_key").notNullable();

    table.text("mime").notNullable();

    table.bigInteger("size").notNullable();

    table.text("status").notNullable();

    table.integer("uploaded_by")
      .nullable()
      .references("id")
      .inTable("app_test.users");

    table.timestamp("created_at", { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());

    table.timestamp("updated_at", { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());

    table.check(
      "size >= 0",
      [],
      "customer_documents_size_check"
    );

    table.check(
      "type <> '' AND storage_key <> '' AND mime <> ''",
      [],
      "customer_documents_required_fields_check"
    );
  });

  await knex.raw(`
    CREATE INDEX customer_documents_customer_idx
    ON app_test.customer_documents (company_id, customer_id)
  `);
}

export async function down(knex) {
  await knex.schema.withSchema("app_test")
    .dropTableIfExists("customer_documents");
}
