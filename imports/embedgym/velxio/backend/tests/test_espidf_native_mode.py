"""Native ESP-IDF project detection for the testbench's esp32s3_espidf
variants: an app_main project compiles as-is; anything with a .ino (or with
no app_main) keeps its existing Arduino/translation path.
"""
from __future__ import annotations

from app.services.espidf_compiler import _APPSTART_COMPONENT_DIR, _NATIVE_TEMPLATE_DIR, ESPIDFCompiler


def test_app_main_project_is_native() -> None:
    files = [{'name': 'main.c', 'content': 'void app_main(void) { }'}]
    assert ESPIDFCompiler.is_native_idf(files)


def test_multi_file_project_is_native() -> None:
    files = [
        {'name': 'util.c', 'content': 'int helper(void) { return 1; }'},
        {'name': 'main.c', 'content': '#include "u.h"\nvoid app_main() {}'},
    ]
    assert ESPIDFCompiler.is_native_idf(files)


def test_ino_sketch_is_not_native() -> None:
    files = [{'name': 'sketch.ino', 'content': 'void setup() {} void loop() {}'}]
    assert not ESPIDFCompiler.is_native_idf(files)


def test_ino_wins_even_if_app_main_appears() -> None:
    files = [
        {'name': 'sketch.ino', 'content': '// mentions app_main() in a comment'},
    ]
    assert not ESPIDFCompiler.is_native_idf(files)


def test_plain_c_without_app_main_is_not_native() -> None:
    files = [{'name': 'main.c', 'content': 'int main(void) { return 0; }'}]
    assert not ESPIDFCompiler.is_native_idf(files)


# The native skeleton is what the testbench hands its agents as fixed files
# (EmbedGym's docker/targets.py). The merged image and the marker component
# outside it are load-bearing: a build without them does not grade at all.
# Agents never see the component, so it must not be in the skeleton.
def test_native_template_is_complete() -> None:
    for rel in (
        'CMakeLists.txt',
        'main/CMakeLists.txt',
        'sdkconfig.defaults',
        'partitions.csv',
    ):
        assert (_NATIVE_TEMPLATE_DIR / rel).is_file(), rel
    assert not (_NATIVE_TEMPLATE_DIR / 'embedgym_appstart').exists()
    component = (_APPSTART_COMPONENT_DIR / 'CMakeLists.txt').read_text(encoding='utf-8')
    assert '-Wl,--wrap=app_main' in component
    assert (_APPSTART_COMPONENT_DIR / 'embedgym_appstart.c').is_file()


def test_native_root_cmake_merges_image() -> None:
    root = (_NATIVE_TEMPLATE_DIR / 'CMakeLists.txt').read_text(encoding='utf-8')
    assert 'embedgym_appstart' not in root
    assert 'merge_bin' in root and 'flash_image.bin' in root


def test_native_partition_table_is_the_default_scheme() -> None:
    csv = (_NATIVE_TEMPLATE_DIR / 'partitions.csv').read_text(encoding='utf-8')
    assert csv == ESPIDFCompiler._PARTITION_CSVS['huge_app']
