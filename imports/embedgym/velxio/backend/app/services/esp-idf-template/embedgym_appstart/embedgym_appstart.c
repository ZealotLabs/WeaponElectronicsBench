// Startup hook: marks the moment app_main begins on UART0, then runs it.
#include "esp_rom_sys.h"
#include "esp_log.h"

extern void __real_app_main(void);

void __wrap_app_main(void)
{
    esp_log_level_set("*", ESP_LOG_INFO);
    esp_rom_printf("\x01VLX-APP\x02");
    __real_app_main();
}
