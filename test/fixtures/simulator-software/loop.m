#import <UIKit/UIKit.h>
#import <QuartzCore/QuartzCore.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <fcntl.h>
#include <unistd.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <time.h>

#define W 160
#define H 240
#define RING_HDR 4096
#define RING_SLOTS 3

struct ring_slot {
    uint64_t seq;
    uint64_t time_ns;
    uint32_t width, height, stride, age_us;
};
struct ring_hdr {
    uint32_t magic, version, nslots, slot_bytes, width, height, stride, pad0;
    uint64_t seq;
    uint32_t latest, pad1;
    uint64_t pad2[2];
    struct ring_slot slots[4];
};

static uint64_t now_ns(void) {
    struct timespec ts;
    clock_gettime(CLOCK_REALTIME, &ts);
    return (uint64_t) ts.tv_sec * 1000000000ull + (uint64_t) ts.tv_nsec;
}

static uint64_t fnv(const uint8_t* p, size_t n) {
    uint64_t h = 1469598103934665603ull;
    for (size_t i = 0; i < n; i++) { h ^= p[i]; h *= 1099511628211ull; }
    return h;
}

int main(int argc, char** argv) {
    (void) argc; (void) argv;
    @autoreleasepool {
        NSLog(@"SIMUWEB_LOOP_START");

        UIView* root = [[UIView alloc] initWithFrame:CGRectMake(0, 0, W, H)];
        root.backgroundColor = [UIColor colorWithRed:0.11 green:0.24 blue:0.58 alpha:1.0];

        UILabel* label = [[UILabel alloc] initWithFrame:CGRectMake(40, 200, 240, 60)];
        label.text = @"Tap to test";
        label.textColor = UIColor.whiteColor;
        label.textAlignment = NSTextAlignmentCenter;
        [root addSubview:label];

        UIButton* button = [UIButton buttonWithType:UIButtonTypeSystem];
        button.frame = CGRectMake(70, 300, 180, 56);
        button.backgroundColor = UIColor.whiteColor;
        button.layer.cornerRadius = 12;
        [button setTitle:@"Tap to test" forState:UIControlStateNormal];
        [root addSubview:button];

        NSMutableArray<UIView*>* markers = [NSMutableArray array];
        for (int i = 0; i < 8; i++) {
            UIView* m = [[UIView alloc] initWithFrame:CGRectMake(60 + i * 25, 80, 18, 24)];
            m.backgroundColor = UIColor.blackColor;
            [root addSubview:m];
            [markers addObject:m];
        }

        CGColorSpaceRef cs = CGColorSpaceCreateDeviceRGB();
        if (!cs) { NSLog(@"SIMUWEB_LOOP_ERR colorspace"); return 2; }
        size_t stride = W * 4;
        static uint8_t pixels[W * H * 4];
        memset(pixels, 0, sizeof pixels);

        const char* path = getenv("SIMFB_RING");
        if (!path) path = "/Volumes/SystemRoot/work/simfb.ring";
        size_t slot_bytes = (stride * H + 4095) & ~(size_t) 4095;
        size_t len = RING_HDR + RING_SLOTS * slot_bytes;
        int fd = open(path, O_RDWR | O_CREAT | O_TRUNC, 0644);
        if (fd < 0) { NSLog(@"SIMUWEB_LOOP_ERR open errno=%d", errno); return 2; }
        if (ftruncate(fd, (off_t) len) != 0) { NSLog(@"SIMUWEB_LOOP_ERR ftruncate errno=%d", errno); return 2; }
        struct ring_hdr hdr;
        memset(&hdr, 0, sizeof hdr);
        hdr.magic = 0x52424653; // "SFBR" little-endian
        hdr.version = 2;
        hdr.nslots = RING_SLOTS;
        hdr.slot_bytes = (uint32_t) slot_bytes;
        hdr.width = W;
        hdr.height = H;
        hdr.stride = (uint32_t) stride;
        if (pwrite(fd, &hdr, RING_HDR, 0) != RING_HDR) { NSLog(@"SIMUWEB_LOOP_ERR hdr errno=%d", errno); return 2; }

        int sf = open("/Volumes/SystemRoot/work/loop.started", O_WRONLY | O_CREAT | O_TRUNC, 0644);
        NSLog(@"SIMUWEB_LOOP_STARTED fd=%d errno=%d", sf, errno);
        if (sf >= 0) { write(sf, "1", 1); close(sf); }

        uint64_t start = now_ns();
        uint64_t tap_at = 0;
        int tap_frame = -1, tapped = 0;
        const char* ext = getenv("SIMUWEB_EXTERNAL_TAP");
        int external = ext && ext[0] == '1';
        int frames = 0, distinct = 0;
        uint64_t last_hash = 0;
        double tap_ms = -1;

        for (int i = 0; i < 900; i++) {
            @autoreleasepool {
                for (int m = 0; m < 8; m++) {
                    markers[m].backgroundColor = (((i + 1) >> m) & 1) ? UIColor.whiteColor : UIColor.blackColor;
                }
                if (!tapped) {
                    int do_tap = 0;
                    if (external) {
                        uint32_t cmd = 0;
                        if (pread(fd, &cmd, 4, 28) == 4 && cmd == 1) {
                            do_tap = 1;
                            uint32_t zero = 0;
                            pwrite(fd, &zero, 4, 28);
                        }
                    } else if (i == 30) {
                        do_tap = 1;
                    }
                    if (do_tap) {
                        tapped = 1;
                        tap_frame = i;
                        tap_at = now_ns();
                        label.text = @"Touch received";
                        root.backgroundColor = [UIColor colorWithRed:0.06 green:0.56 blue:0.36 alpha:1.0];
                        [button setTitle:@"Touch received" forState:UIControlStateNormal];
                        if (!external)
                            [button sendActionsForControlEvents:UIControlEventTouchDown];
                    }
                }

                CGContextRef ctx = CGBitmapContextCreate(pixels, W, H, 8, stride, cs,
                    kCGBitmapByteOrder32Little | kCGImageAlphaPremultipliedFirst);
                if (ctx) {
                    [root.layer renderInContext:ctx];
                    CGContextRelease(ctx);
                }

                uint64_t h = fnv(pixels, stride * H);
                if (h != last_hash) { distinct++; last_hash = h; }

                uint64_t seq = (uint64_t) i + 1;
                uint32_t slot = (uint32_t) (seq % RING_SLOTS);
                uint64_t zero = 0;
                pwrite(fd, &zero, 8, 64 + 32 * slot);
                pwrite(fd, pixels, stride * H, RING_HDR + (size_t) slot * slot_bytes);
                struct ring_slot rs;
                memset(&rs, 0, sizeof rs);
                rs.seq = seq;
                rs.time_ns = now_ns();
                rs.width = W;
                rs.height = H;
                rs.stride = (uint32_t) stride;
                pwrite(fd, &rs, sizeof rs, 64 + 32 * slot);
                pwrite(fd, &slot, 4, 40);
                pwrite(fd, &seq, 8, 32);

                if (tapped && tap_frame >= 0 && i > tap_frame && tap_ms < 0) {
                    tap_ms = (double) (now_ns() - tap_at) / 1e6;
                }

                frames++;
                if ((i % 30) == 0)
                    NSLog(@"SIMUWEB_FRAME %d", i);
            }
            uint64_t target = start + (uint64_t) (i + 1) * 33333333ull;
            uint64_t t = now_ns();
            if (t < target)
                usleep((useconds_t) ((target - t) / 1000));
        }

        double secs = (double) (now_ns() - start) / 1e9;
        NSLog(@"SIMUWEB_FPS frames=%d distinct=%d sec=%.1f fps=%.1f tap_ms=%.1f",
              frames, distinct, secs, frames / secs, tap_ms);
        return 0;
    }
}
