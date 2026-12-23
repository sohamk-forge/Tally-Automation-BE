const SCHEMA = "app_test";

export async function up(knex) {

    // Add job card number column
    await knex.schema
        .withSchema(SCHEMA)
        .alterTable("job_cards", (table) => {
            table.text("job_card_no").nullable();
        });

    // Generate numbers for existing job cards
    await knex.raw(`
        UPDATE ${SCHEMA}.job_cards
        SET job_card_no = 'JC-' ||
            TO_CHAR(
                entry_at AT TIME ZONE 'Asia/Kolkata',
                'YYMM'
            ) ||
            '-' ||
            LPAD(
                id::text,
                GREATEST(5, LENGTH(id::text)),
                '0'
            )
    `);

    // Make job card number required and unique
    await knex.raw(`
        ALTER TABLE ${SCHEMA}.job_cards

        ALTER COLUMN job_card_no SET NOT NULL,

        ADD CONSTRAINT job_cards_company_job_card_no_uq
        UNIQUE (company_id, job_card_no)
    `);

    // Automatically generate job card number on insertion
    await knex.raw(`
        CREATE FUNCTION ${SCHEMA}.generate_service_job_card_no()
        RETURNS TRIGGER
        LANGUAGE plpgsql
        AS $$
        BEGIN

            IF TG_OP = 'UPDATE' THEN

                IF NEW.job_card_no IS DISTINCT FROM OLD.job_card_no THEN
                    RAISE EXCEPTION 'Job card number cannot be changed'
                        USING ERRCODE = '23514';
                END IF;

                RETURN NEW;

            END IF;

            NEW.job_card_no := 'JC-' ||
                TO_CHAR(
                    NEW.entry_at AT TIME ZONE 'Asia/Kolkata',
                    'YYMM'
                ) ||
                '-' ||
                LPAD(
                    NEW.id::text,
                    GREATEST(5, LENGTH(NEW.id::text)),
                    '0'
                );

            RETURN NEW;

        END;
        $$;
    `);

    // Generate number and prevent later modification
    await knex.raw(`
        CREATE TRIGGER job_cards_generate_number
        BEFORE INSERT OR UPDATE OF job_card_no
        ON ${SCHEMA}.job_cards
        FOR EACH ROW
        EXECUTE FUNCTION ${SCHEMA}.generate_service_job_card_no()
    `);
}

export async function down(knex) {

    await knex.raw(`
        DROP TRIGGER IF EXISTS job_cards_generate_number
        ON ${SCHEMA}.job_cards
    `);

    await knex.raw(`
        DROP FUNCTION IF EXISTS
        ${SCHEMA}.generate_service_job_card_no()
    `);

    await knex.schema
        .withSchema(SCHEMA)
        .alterTable("job_cards", (table) => {

            table.dropUnique(
                ["company_id", "job_card_no"],
                "job_cards_company_job_card_no_uq"
            );

            table.dropColumn("job_card_no");
        });
}