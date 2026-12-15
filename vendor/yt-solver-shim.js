self.require = function (name) {
    return (self.lib && self.lib.lib && self.lib.lib[name]) || null;
};
