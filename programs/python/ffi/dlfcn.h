#ifndef VOS_DLFCN_H
#define VOS_DLFCN_H
#define RTLD_LAZY 1
#define RTLD_NOW 2
#define RTLD_GLOBAL 0x100
#define RTLD_LOCAL 0
void *dlopen(const char *name, int mode);
void *dlsym(void *lib, const char *name);
int dlclose(void *lib);
char *dlerror(void);
#endif
