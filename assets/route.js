// Anything that is not a channel address goes to the directory.
if (!/^\/(room|channel)\/[a-z0-9]{3,12}(\/[^/]*)?\/?$/.test(location.pathname)) location.replace("/channels/");
