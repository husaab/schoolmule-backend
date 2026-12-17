-- School bells: the private "bell-sounds" storage bucket (a school's own
-- bell sounds). Run in the Supabase SQL editor; not mirrored in the test
-- seed. Files are read through signed URLs only.
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('bell-sounds', 'bell-sounds', false, 20971520, ARRAY['audio/mpeg','audio/wav'])
ON CONFLICT (id) DO NOTHING;
