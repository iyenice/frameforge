#!/bin/sh
# Generates the small test videos the test suite uses (needs ffmpeg with libx264, libx265, libvpx-vp9, libopus).
set -e
D="$(dirname "$0")/samples"; mkdir -p "$D"; cd "$D"; F="ffmpeg -hide_banner -v error -y"
$F -f lavfi -i testsrc2=s=1920x1080:r=30:d=4 -f lavfi -i sine=f=440:d=4 -c:v libx264 -preset ultrafast -pix_fmt yuv420p -c:a aac -b:a 128k h264_1080.mp4
printf '1\n00:00:00,500 --> 00:00:02,000\nHello\n\n2\n00:00:02,500 --> 00:00:03,500\nWorld\n' > s.srt
$F -f lavfi -i testsrc2=s=1280x720:r=24000/1001:d=4 -f lavfi -i sine=f=440:d=4 -f lavfi -i sine=f=300:d=4 -i s.srt -map 0 -map 1 -map 2 -map 3 -vf "format=yuv420p10le,setparams=color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc" -c:v libx265 -preset ultrafast -x265-params log-level=error:colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc -color_trc smpte2084 -color_primaries bt2020 -colorspace bt2020nc -c:a:0 dca -strict -2 -ac:a:0 6 -c:a:1 ac3 -c:s srt -metadata:s:a:0 language=eng -metadata:s:a:1 language=tur hevc10.mkv
$F -f lavfi -i testsrc2=s=720x576:r=25:d=4 -f lavfi -i sine=f=440:d=4 -c:v mpeg2video -flags +ilme+ildct -vf interlace,setfield=tff -b:v 4M -c:a mp2 inter.ts
$F -display_rotation 90 -i h264_1080.mp4 -c copy rot.mov
$F -f lavfi -i sine=f=440:d=5 -c:a flac song.flac
$F -f lavfi -i testsrc2=s=853x479:r=30:d=3 -c:v libx264 -preset ultrafast -pix_fmt yuv444p odd.mp4
$F -f lavfi -i testsrc2=s=640x360:r=60:d=3 -f lavfi -i sine=f=440:d=3 -c:v libvpx-vp9 -deadline realtime -cpu-used 8 -c:a libopus "vp9 clip (60fps).webm"
$F -i h264_1080.mp4 -c:v libx265 -crf 38 -preset fast -x265-params log-level=error -c:a copy tiny.mp4
$F -i h264_1080.mp4 -c:v mpeg4 -q:v 3 -c:a mp3 old.avi
$F -f lavfi -i testsrc2=s=1280x720:r=30:d=20 -f lavfi -i sine=d=20 -c:v libx264 -preset ultrafast -crf 16 -c:a aac long.mp4
# HDR: HLG (what phones record) and HDR10 with mastering metadata inside the stream
$F -f lavfi -i testsrc2=s=1280x720:r=30:d=3 -f lavfi -i sine=f=440:d=3 -vf "zscale=tin=bt709:pin=bt709:min=bt709:t=arib-std-b67:p=bt2020:m=bt2020nc,format=yuv420p10le" -c:v libx265 -preset ultrafast -crf 20 -tag:v hvc1 -color_primaries bt2020 -color_trc arib-std-b67 -colorspace bt2020nc -x265-params log-level=error -c:a aac hdr_hlg.mov
$F -f lavfi -i testsrc2=s=1280x720:r=30:d=3 -vf "zscale=tin=bt709:pin=bt709:min=bt709:t=smpte2084:p=bt2020:m=bt2020nc:npl=300,format=yuv420p10le" -c:v libx265 -preset ultrafast -crf 20 -tag:v hvc1 -color_primaries bt2020 -color_trc smpte2084 -colorspace bt2020nc -x265-params "log-level=error:master-display=G(13250,34500)B(7500,3000)R(34000,16000)WP(15635,16450)L(10000000,50):max-cll=1000,400" hdr_pq.mp4
echo "samples in $D"
