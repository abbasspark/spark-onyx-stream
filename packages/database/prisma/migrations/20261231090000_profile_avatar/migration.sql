-- A picture a viewer chose for a profile, by name. Empty: the first letter of its name.
ALTER TABLE "viewer_profiles" ADD COLUMN "avatar" TEXT;
