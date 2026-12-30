cmake_minimum_required(VERSION 3.16)
set(CMAKE_BUILD_TYPE Release)
set(PROJECT_VER 1)
set(PYTHON_DEPS_CHECKED 1)
include($ENV{IDF_PATH}/tools/cmake/project.cmake)

# Sub-projects (the bootloader) build through their own cmake + ninja; pass
# them the quiet flags and a make program that runs ninja quietly.
set(_ninja_quiet "${CMAKE_BINARY_DIR}/ninja-quiet")
idf_build_set_property(EXTRA_CMAKE_ARGS
    "--log-level=ERROR;-Wno-deprecated;-DCMAKE_MAKE_PROGRAM=${_ninja_quiet}" APPEND)

project(velxio-sketch)

file(WRITE "${_ninja_quiet}" "#!/bin/sh\nexec \"${CMAKE_MAKE_PROGRAM}\" --quiet \"$@\"\n")
file(CHMOD "${_ninja_quiet}" PERMISSIONS
    OWNER_READ OWNER_WRITE OWNER_EXECUTE GROUP_READ GROUP_EXECUTE WORLD_READ WORLD_EXECUTE)

# build/flash_image.bin: bootloader + partition table + app, merged.
idf_build_get_property(_build_dir BUILD_DIR)
idf_build_get_property(_partition_bin PARTITION_TABLE_BIN_PATH)
partition_table_get_partition_info(_app_offset "--partition-boot-default" "offset")
if(NOT _app_offset OR NOT BOOTLOADER_OFFSET OR NOT PARTITION_TABLE_OFFSET)
    message(FATAL_ERROR "flash offsets unresolved (app='${_app_offset}')")
endif()
add_custom_target(flash_image ALL
    COMMAND ${ESPTOOLPY} merge_bin -o "${_build_dir}/flash_image.bin"
        ${BOOTLOADER_OFFSET} "${BOOTLOADER_BUILD_DIR}/bootloader.bin"
        ${PARTITION_TABLE_OFFSET} "${_partition_bin}"
        ${_app_offset} "${_build_dir}/${PROJECT_BIN}"
    DEPENDS app bootloader partition_table_bin
    VERBATIM)
