-- AlterTable
ALTER TABLE "Download" ADD COLUMN "durationSeconds" REAL;
ALTER TABLE "Download" ADD COLUMN "processedSeconds" REAL NOT NULL DEFAULT 0;
ALTER TABLE "Download" ADD COLUMN "speed" REAL;
ALTER TABLE "Download" ADD COLUMN "estimatedBytes" BIGINT;
