# Gimålistan

En liten webbapp för återkommande och enstaka uppgifter i ett hushåll. Statiska filer utan byggsteg; data, inloggning och foton ligger i Supabase.

Här finns bara kod. Uppgifterna ligger i databasen och i ett separat privat repo.

- `databas.sql` – tabeller och åtkomstregler. Bara konton i tabellen `members` kommer åt något.
- `config.js` – projektets adress och publika nyckel. Den hemliga nyckeln får aldrig ligga här.
- `vendor/supabase.js` – supabase-js 2.121.0.

## Test

`test/stub.sql` och `test/server.mjs` efterliknar Supabase mot en lokal Postgres och PostgREST (port 4401). `test/databas.sh` provar behörigheterna.
