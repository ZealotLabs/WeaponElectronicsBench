file(GLOB _srcs
    "${CMAKE_CURRENT_LIST_DIR}/*.cpp"
    "${CMAKE_CURRENT_LIST_DIR}/*.c")
idf_component_register(
    SRCS ${_srcs}
    INCLUDE_DIRS "."
)
