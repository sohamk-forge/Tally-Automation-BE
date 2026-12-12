export async function up(knex) {
    await knex.raw(`
        ALTER TABLE app_test.employees
        ALTER COLUMN branch_id DROP NOT NULL,
        ALTER COLUMN role DROP NOT NULL;
    `);

    await knex.raw(`
        ALTER TABLE app_test.employees
        ADD COLUMN mapping_status TEXT
        NOT NULL DEFAULT 'pending';
    `);

    await knex.raw(`
        UPDATE app_test.employees
        SET mapping_status = 'mapped'
        WHERE branch_id IS NOT NULL
          AND role IS NOT NULL
          AND user_id IS NOT NULL;
    `);

    await knex.raw(`
        ALTER TABLE app_test.employees
        ADD CONSTRAINT employees_mapping_status_check
        CHECK (
            mapping_status IN ('pending', 'mapped')
        );
    `);

    await knex.raw(`
        ALTER TABLE app_test.employees
        ADD CONSTRAINT employees_mapping_fields_check
        CHECK (
            mapping_status = 'pending'
            OR (
                mapping_status = 'mapped'
                AND branch_id IS NOT NULL
                AND role IS NOT NULL
                AND user_id IS NOT NULL
            )
        );
    `);
}

export async function down(knex) {
    const result = await knex.raw(`
        SELECT COUNT(*) AS count
        FROM app_test.employees
        WHERE branch_id IS NULL
           OR role IS NULL;
    `);

    if (Number(result.rows[0].count) > 0) {
        throw new Error(
            "Cannot rollback: unmapped employees exist"
        );
    }

    await knex.raw(`
        ALTER TABLE app_test.employees
        DROP CONSTRAINT employees_mapping_fields_check,
        DROP CONSTRAINT employees_mapping_status_check,
        DROP COLUMN mapping_status;
    `);

    await knex.raw(`
        ALTER TABLE app_test.employees
        ALTER COLUMN branch_id SET NOT NULL,
        ALTER COLUMN role SET NOT NULL;
    `);
}