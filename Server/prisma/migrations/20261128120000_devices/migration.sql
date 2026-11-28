-- CreateTable
CREATE TABLE "devices" (
    "id" UUID NOT NULL,
    "public_id" TEXT NOT NULL,
    "user_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "model" TEXT,
    "platform" TEXT NOT NULL DEFAULT 'android',
    "fcm_token" TEXT,
    "last_seen_at" TIMESTAMPTZ,
    "revoked_at" TIMESTAMPTZ,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "devices_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "devices_public_id_key" ON "devices"("public_id");

-- CreateIndex
CREATE UNIQUE INDEX "devices_fcm_token_key" ON "devices"("fcm_token");

-- CreateIndex
CREATE INDEX "devices_user_id_idx" ON "devices"("user_id");

-- CreateIndex
CREATE INDEX "refresh_tokens_device_id_idx" ON "refresh_tokens"("device_id");

-- AddForeignKey
ALTER TABLE "refresh_tokens" ADD CONSTRAINT "refresh_tokens_device_id_fkey" FOREIGN KEY ("device_id") REFERENCES "devices"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "devices" ADD CONSTRAINT "devices_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- A public id is 9 or 10 digits and never starts with 0. The service generates it from a CSPRNG;
-- this constraint makes sure nothing else (a script, a future code path) can store another shape.
-- The API issues 9 digits today (PUBLIC_ID_LENGTH); 10 stays allowed here so that lengthening the id
-- before launch is a one-line change that needs no migration.
-- Prisma does not model CHECK constraints, so it is added by hand and ignored by drift detection.
ALTER TABLE "devices" ADD CONSTRAINT "devices_public_id_shape" CHECK ("public_id" ~ '^[1-9][0-9]{8,9}$');
