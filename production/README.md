# Eval server: production

The eval server runs on the same EC2 as Zuvy production, at `https://evaluation-prod.zuvy.org`.

| | Zuvy | Eval server |
|---|---|---|
| Containers | its own | `zuvy-eval-server-prod`, `zuvy-eval-redis-prod` |
| Port on the machine | 4777–4780 | 5010, and 6380 for Redis |
| Redis | its own | its own |
| Database | `main`, schema `main` | the same database, in its own 21 tables |

**The rule for the database:** the eval server only creates and changes its own tables. It reads some
of Zuvy's, and never alters them. The container does not touch the database structure at all
(`SKIP_EVAL_MIGRATIONS=1`); every change is run by hand.

**Never run `npm run migration:push` from the Zuvy project on production.** It makes the database match
Zuvy's own list of tables, and most of the eval tables are not on that list, so it can offer to delete them.

Production runs the `production` branch. A release goes `dev` → `stage` → `production`, one pull request each.
Nothing deploys by itself when `production` changes.

## First-time set-up

Run these on the production server. Stop at any step whose result is not the one described.

### 1. Get the code and make the settings file

```bash
cd ~ && git clone -b production https://github.com/navgurukul/zuvy-eval-server.git && cd zuvy-eval-server
bash production/prod.sh env
nano .env.prod
```

The second line copies the database login and the JWT secret from Zuvy's file without showing them.
In `nano`, fill in `OPENAI_KEY`, `GOOGLE_GENAI_API_KEY` and `OPENSEARCH_HOST` (the same one stage uses). Then:

```bash
bash production/prod.sh check
```

It says whether anything is empty, whether the JWT secret matches Zuvy's, and whether both AI keys work.

### 2. Look at the database (reads only)

```bash
bash production/prod.sh sql production/preflight.sql
```

- Part 1 says database `main` and `may_create` is `t`.
- Part 2 lists only `zuvy_questions`, `topic`, `zuvy_question_explanations` and `question_index_outbox`, each
  with its `_id_seq`, and part 3 says each has 0 rows. These are the eval server's own, made earlier and never
  used. **If it lists anything else, stop.** That table belongs to someone else.
- Part 4 has 0 rows.

### 3. Create the other tables

```bash
bash production/prod.sh sql production/001_create_eval_tables.sql
```

It creates 17 tables and adds one column to `zuvy_questions`. The last line is `COMMIT`. On any error, nothing
is changed. Running it twice is refused.

### 4. Let the server use the question search

In the AWS console:

1. **IAM → Roles → Create role**, for EC2, named `zuvy-eval-prod`. Give it one inline policy, with the
   ARN of the OpenSearch collection:

   ```json
   {
     "Version": "2012-10-17",
     "Statement": [
       { "Effect": "Allow", "Action": "aoss:APIAccessAll", "Resource": "<collection ARN>" }
     ]
   }
   ```

2. **OpenSearch → Serverless → Data access policies → Create**, using the JSON editor:

   ```json
   [
     {
       "Rules": [
         {
           "ResourceType": "index",
           "Resource": ["index/<collection name>/prod_*"],
           "Permission": ["aoss:DescribeIndex", "aoss:ReadDocument", "aoss:WriteDocument"]
         }
       ],
       "Principal": ["<role ARN>"]
     }
   ]
   ```

3. **EC2 → the production instance → Actions → Security → Modify IAM role** → `zuvy-eval-prod`.

Then make production's empty index, once, from the **dev/stage** server, whose role may already create one:

```bash
cd ~/zuvy-eval-server && git fetch origin
for f in create-opensearch-index reindex-questions-to-opensearch; do
  git show origin/production:scripts/$f.js > /tmp/$f.js && docker cp /tmp/$f.js zuvy-eval-server-stage:/app/scripts/
done
docker exec -e OPENSEARCH_INDEX_PREFIX=prod_ zuvy-eval-server-stage node scripts/create-opensearch-index.js
docker exec -e OPENSEARCH_INDEX_PREFIX=prod_ zuvy-eval-server-stage node scripts/create-opensearch-index.js --confirm
```

The first `docker exec` changes nothing. It must say `create prod_questions` before you run the second.

### 5. Start it

A full disk would stop Zuvy too, so check for at least 8 GB free, and that both ports are unused:

```bash
df -h /
sudo ss -ltnp | grep -E ':(5010|6380) ' || echo "ports free"
docker compose -f docker-compose.prod.yml up -d --build
curl -s --retry 20 --retry-delay 2 --retry-connrefused -o /dev/null -w '%{http_code}\n' http://127.0.0.1:5010/api
docker logs zuvy-eval-server-prod 2>&1 | grep -E 'Database connected|Server running'
```

`curl` waits for the app to start and prints `200`; the log shows both lines.

Then check the question search. This changes nothing:

```bash
docker cp scripts/reindex-questions-to-opensearch.js zuvy-eval-server-prod:/app/scripts/
docker exec zuvy-eval-server-prod node scripts/reindex-questions-to-opensearch.js
```

It says the AWS credentials are ok, `prod_questions` exists, and the mapping is ok.

### 6. Open it to the internet

```bash
sudo cp -r /etc/nginx ~/nginx-backup-$(date +%F)
sudo cp production/nginx/evaluation-prod.zuvy.org.conf /etc/nginx/sites-available/evaluation-prod.zuvy.org
sudo ln -s /etc/nginx/sites-available/evaluation-prod.zuvy.org /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
sudo certbot --nginx --redirect -d evaluation-prod.zuvy.org
```

If `nginx -t` reports an error, nothing is reloaded and Zuvy keeps running: remove the link you just made.

## Changing a setting

Edit `.env.prod`, then run `docker compose -f docker-compose.prod.yml up -d`. A plain `restart` keeps the old
settings.

## Later releases

```bash
cd ~/zuvy-eval-server
docker tag zuvy-eval-server:prod zuvy-eval-server:prod-old
git pull --ff-only
docker compose -f docker-compose.prod.yml up -d --build
```

If a release adds a file to `migrations/`, its change has to be run by hand on production first.

To go back to the previous version:

```bash
docker tag zuvy-eval-server:prod-old zuvy-eval-server:prod
docker compose -f docker-compose.prod.yml up -d --no-build
```
