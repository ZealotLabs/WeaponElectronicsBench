# Outside the project: the backend adds it to native builds, and the testbench
# env image installs it in IDF_PATH/components so agents' builds always link it.
idf_component_register(SRCS "embedgym_appstart.c")
target_link_libraries(${COMPONENT_LIB} INTERFACE "-Wl,--wrap=app_main" "-Wl,-u,__wrap_app_main")
