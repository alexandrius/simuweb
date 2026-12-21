#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/ios-wasm64-env.sh"
ROOT="$IOS_WASM64_ROOT"
PREFIX="$ROOT/port/wasm64-target"
BUILD="$ROOT/port/wasm64-build"
MESON="$ROOT/port/wasm-venv/bin/meson"
SDK="$ROOT/port/emsdk64/upstream/emscripten"
mkdir -p "$PREFIX/include" "$PREFIX/lib/pkgconfig" "$BUILD/bin"

# These wrappers also apply to compiler/linker checks in the build systems.
for compiler in emcc em++; do
  cat > "$BUILD/bin/$compiler" <<EOF
#!/usr/bin/env bash
exec "$SDK/$compiler" -m64 -pthread "\$@"
EOF
  chmod +x "$BUILD/bin/$compiler"
done
CC="$BUILD/bin/emcc"
AR="$SDK/emar"
cat > "$BUILD/cross.meson" <<EOF
[host_machine]
system = 'emscripten'
cpu_family = 'wasm64'
cpu = 'wasm64'
endian = 'little'
[binaries]
c = '$CC'
cpp = '$BUILD/bin/em++'
ar = '$AR'
ranlib = '$SDK/emranlib'
pkgconfig = ['pkg-config', '--static']
[built-in options]
c_args = ['-O2']
c_link_args = ['-O2', '-sALLOW_MEMORY_GROWTH=1', '-L$PREFIX/lib']
default_library = 'static'
EOF

mkdir -p "$BUILD/libffi"
python3 "$ROOT/scripts/patch-wasm64-ffi.py"
if [[ ! -f "$BUILD/libffi/Makefile" ]]; then
  (cd "$BUILD/libffi"
   CC="$CC" AR="$AR" RANLIB="$SDK/emranlib" CFLAGS=-O2 \
     "$ROOT/port/wasm64-src/libffi/configure" \
       --host=wasm64-unknown-emscripten --prefix="$PREFIX" \
       --disable-shared --enable-static --disable-docs --disable-multi-os-directory)
fi
make -C "$BUILD/libffi" -j "${JOBS:-6}"
make -C "$BUILD/libffi" install

"$CC" -O2 -c "$ROOT/port/wasm-src/stub/res_query.c" -o "$BUILD/res_query.o"
"$AR" rcs "$PREFIX/lib/libresolv.a" "$BUILD/res_query.o"

if [[ ! -d "$ROOT/port/wasm64-src/libtasn1" ]]; then
  rsync -a --exclude=config.status --exclude=config.log --exclude=config.h \
    --exclude=Makefile --exclude='*.o' --exclude='*.lo' --exclude='*.la' \
    --exclude=.libs --exclude=.deps \
    "$ROOT/port/wasm-src/libtasn1/" "$ROOT/port/wasm64-src/libtasn1/"
fi
mkdir -p "$BUILD/libtasn1"
if [[ ! -f "$BUILD/libtasn1/Makefile" ]]; then
  (cd "$BUILD/libtasn1"
   CC="$CC" AR="$AR" RANLIB="$SDK/emranlib" CFLAGS=-O2 \
     "$ROOT/port/wasm64-src/libtasn1/configure" \
       --host=wasm64-unknown-emscripten --prefix="$PREFIX" \
       --disable-shared --enable-static --disable-doc --disable-gcc-warnings)
fi
make -C "$BUILD/libtasn1/lib" -j "${JOBS:-6}"
make -C "$BUILD/libtasn1/lib" install

# Small compression libraries do not need their command-line tools.
for library in zlib lzfse; do
  mkdir -p "$BUILD/$library"
done
zlib_sources=(adler32 crc32 deflate infback inffast inflate inftrees trees zutil compress uncompr gzclose gzlib gzread gzwrite)
for name in "${zlib_sources[@]}"; do
  "$CC" -O2 -DHAVE_UNISTD_H -I"$ROOT/port/wasm-src/zlib" \
    -c "$ROOT/port/wasm-src/zlib/$name.c" -o "$BUILD/zlib/$name.o"
done
"$AR" rcs "$PREFIX/lib/libz.a" "$BUILD/zlib/"*.o
cp "$ROOT/port/wasm-src/zlib/zlib.h" "$ROOT/port/wasm-src/zlib/zconf.h" "$PREFIX/include/"
cat > "$PREFIX/lib/pkgconfig/zlib.pc" <<EOF
prefix=$PREFIX
libdir=\${prefix}/lib
includedir=\${prefix}/include
Name: zlib
Description: zlib for the isolated memory64 build
Version: 1.3.1
Libs: -L\${libdir} -lz
Cflags: -I\${includedir}
EOF
lzfse_sources=(lzfse_decode lzfse_decode_base lzfse_encode lzfse_encode_base lzfse_fse lzvn_decode_base lzvn_encode_base)
for name in "${lzfse_sources[@]}"; do
  "$CC" -O2 -I"$ROOT/port/wasm-src/lzfse/src" \
    -c "$ROOT/port/wasm-src/lzfse/src/$name.c" -o "$BUILD/lzfse/$name.o"
done
"$AR" rcs "$PREFIX/lib/liblzfse.a" "$BUILD/lzfse/"*.o
cp "$ROOT/port/wasm-src/lzfse/src/lzfse.h" "$PREFIX/include/"
cat > "$PREFIX/lib/pkgconfig/lzfse.pc" <<EOF
prefix=$PREFIX
libdir=\${prefix}/lib
includedir=\${prefix}/include
Name: lzfse
Description: LZFSE for the isolated memory64 build
Version: 1.0
Libs: -L\${libdir} -llzfse
Cflags: -I\${includedir}
EOF

if [[ ! -f "$BUILD/pixman/build.ninja" ]]; then
  "$MESON" setup "$BUILD/pixman" "$ROOT/port/wasm-src/pixman" \
    --cross-file "$BUILD/cross.meson" --prefix "$PREFIX" --libdir lib \
    --buildtype release -Dauto_features=disabled -Dtls=enabled
fi
ninja -C "$BUILD/pixman" -j "${JOBS:-6}"
ninja -C "$BUILD/pixman" install

if [[ ! -f "$BUILD/glib/build.ninja" ]]; then
  "$MESON" setup "$BUILD/glib" "$ROOT/port/wasm-src/glib" \
    --cross-file "$BUILD/cross.meson" --prefix "$PREFIX" --libdir lib \
    --buildtype release -Dtests=false -Dinstalled_tests=false -Dnls=disabled \
    -Dlibmount=disabled -Dselinux=disabled -Dxattr=false -Dsysprof=disabled \
    -Dglib_assert=false -Dglib_checks=false -Dman=false -Dgtk_doc=false \
    --wrap-mode=nodownload --force-fallback-for=pcre2,gvdb
fi
ninja -C "$BUILD/glib" -j "${JOBS:-6}"
ninja -C "$BUILD/glib" install
