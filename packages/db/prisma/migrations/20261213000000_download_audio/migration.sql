-- The audio track a TRANSCODE download encodes (absolute ffprobe index); null = first track.
ALTER TABLE "downloads" ADD COLUMN "audioStreamIndex" INTEGER;
