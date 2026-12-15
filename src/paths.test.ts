import { describe, expect, it } from "vitest";
import { localPaths, PathError, remotePaths } from "./paths";

describe("remotePaths", () => {
  it.each([
    ["/", "a", "/a"],
    ["/var/log", "nginx", "/var/log/nginx"],
    ["/var/log/", "my dir", "/var/log/my dir"],
    ["/", "отчёт.txt", "/отчёт.txt"],
  ])("join %s + %s", (b, n, r) => expect(remotePaths.join(b, n)).toBe(r));

  it.each([
    ["/var/log/nginx", "/var/log"],
    ["/var", "/"],
    ["/", "/"],
    ["/var/log/", "/var"],
  ])("parent %s", (p, r) => expect(remotePaths.parent(p)).toBe(r));

  it("isRoot", () => {
    expect(remotePaths.isRoot("/")).toBe(true);
    expect(remotePaths.isRoot("//")).toBe(true);
    expect(remotePaths.isRoot("/a")).toBe(false);
  });

  it.each([
    ["/var/log", "../lib", "/var/lib"],
    ["/var/log", "/etc/", "/etc"],
    ["/var/log", "", "/var/log"],
    ["/", "..", "/"],
    ["/", "../../..", "/"],
    ["/a", "../../b", "/b"],
    ["/a", "b c/д е", "/a/b c/д е"],
    ["/a", "./b//c/", "/a/b/c"],
    ["/a", "  /x y  ", "/x y"],
    ["/a", "C:\\x", "/a/C:\\x"],
  ])("resolve %s + %s", (b, i, r) => expect(remotePaths.resolve(b, i)).toBe(r));
});

describe("localPaths posix", () => {
  it("join, parent, root", () => {
    expect(localPaths.join("/home/me", "my docs")).toBe("/home/me/my docs");
    expect(localPaths.join("/", "a")).toBe("/a");
    expect(localPaths.parent("/home/me")).toBe("/home");
    expect(localPaths.parent("/home")).toBe("/");
    expect(localPaths.parent("/")).toBe("/");
    expect(localPaths.isRoot("/")).toBe(true);
    expect(localPaths.isRoot("/home")).toBe(false);
  });

  it.each([
    ["/home/me", "../x", undefined, "/home/x"],
    ["/home/me", "/tmp/", undefined, "/tmp"],
    ["/home/me", "~", "/home/me", "/home/me"],
    ["/home/me", "~/Загрузки", "/home/me", "/home/me/Загрузки"],
    ["/", "..", undefined, "/"],
    ["/home/me", "a\\b", undefined, "/home/me/a\\b"],
  ])("resolve %s + %s", (b, i, h, r) => expect(localPaths.resolve(b, i, h)).toBe(r));
});

describe("localPaths windows", () => {
  it("join and parent", () => {
    expect(localPaths.join("C:\\Users\\Roman", "Downloads")).toBe("C:\\Users\\Roman\\Downloads");
    expect(localPaths.join("C:\\", "Users")).toBe("C:\\Users");
    expect(localPaths.parent("C:\\Users\\Roman\\Downloads")).toBe("C:\\Users\\Roman");
    expect(localPaths.parent("C:\\Users")).toBe("C:\\");
    expect(localPaths.parent("C:\\")).toBe("C:\\");
    expect(localPaths.isRoot("C:\\")).toBe(true);
    expect(localPaths.isRoot("C:")).toBe(true);
    expect(localPaths.isRoot("C:\\Users")).toBe(false);
  });

  it.each([
    ["C:\\Users\\Roman", "..\\Public", "C:\\Users\\Public"],
    ["C:\\Users\\Roman", "../Public", "C:\\Users\\Public"],
    ["C:\\Users", "D:\\Data\\", "D:\\Data"],
    ["C:\\Users", "d:/data/x y", "D:\\data\\x y"],
    ["C:\\", "..", "C:\\"],
    ["C:\\Users", "\\Windows", "C:\\Windows"],
    ["C:\\Users", "..\\..\\..", "C:\\"],
    ["C:\\Users", "Мои документы", "C:\\Users\\Мои документы"],
  ])("resolve %s + %s", (b, i, r) => expect(localPaths.resolve(b, i)).toBe(r));

  it("home with tilde", () => {
    expect(localPaths.resolve("C:\\Windows", "~\\Desktop", "C:\\Users\\Roman")).toBe("C:\\Users\\Roman\\Desktop");
  });
});

describe("localPaths UNC", () => {
  it("root, parent, join", () => {
    expect(localPaths.isRoot("\\\\srv\\share")).toBe(true);
    expect(localPaths.isRoot("\\\\srv\\share\\")).toBe(true);
    expect(localPaths.isRoot("\\\\srv\\share\\dir")).toBe(false);
    expect(localPaths.parent("\\\\srv\\share\\dir\\sub")).toBe("\\\\srv\\share\\dir");
    expect(localPaths.parent("\\\\srv\\share\\dir")).toBe("\\\\srv\\share\\");
    expect(localPaths.parent("\\\\srv\\share\\")).toBe("\\\\srv\\share\\");
    expect(localPaths.join("\\\\srv\\share\\", "a b")).toBe("\\\\srv\\share\\a b");
  });

  it("resolve stays inside share", () => {
    expect(localPaths.resolve("\\\\srv\\share\\dir", "..\\..\\..")).toBe("\\\\srv\\share\\");
    expect(localPaths.resolve("C:\\x", "\\\\srv\\share\\a\\")).toBe("\\\\srv\\share\\a");
  });
});

describe("strict resolving", () => {
  it("relative input without an absolute base is an error", () => {
    expect(() => localPaths.resolve("", "docs")).toThrow(PathError);
    expect(() => localPaths.resolve("docs", "x")).toThrow(PathError);
    expect(() => localPaths.resolve("", "..")).toThrow(PathError);
    expect(() => remotePaths.resolve("", "x")).toThrow(PathError);
    expect(() => remotePaths.resolve("rel", "x")).toThrow(PathError);
    expect(localPaths.resolve("", "/tmp/x")).toBe("/tmp/x");
    expect(localPaths.resolve("", "C:\\x")).toBe("C:\\x");
    expect(remotePaths.resolve("", "/etc")).toBe("/etc");
  });

  it("remote ~ is an error, not a folder name", () => {
    expect(() => remotePaths.resolve("/var/log", "~")).toThrow(PathError);
    expect(() => remotePaths.resolve("/var/log", "~/x")).toThrow(PathError);
    expect(remotePaths.resolve("/var/log", "~x")).toBe("/var/log/~x");
  });

  it("POSIX: // is not UNC, a: and C:\\ are plain names", () => {
    expect(localPaths.resolve("/home/me", "//tmp/x")).toBe("/tmp/x");
    expect(localPaths.resolve("/home/me", "a:")).toBe("/home/me/a:");
    expect(localPaths.resolve("/home/me", "C:\\x")).toBe("/home/me/C:\\x");
    expect(localPaths.resolve("/home/me", "\\\\srv\\share")).toBe("/home/me/\\\\srv\\share");
  });

  it("Windows: C:foo is rejected, /tmp is the root of the current drive, UNC must be complete", () => {
    expect(() => localPaths.resolve("C:\\Users", "C:foo")).toThrow(PathError);
    expect(localPaths.resolve("C:\\Users", "C:")).toBe("C:\\");
    expect(localPaths.resolve("D:\\Data\\x", "/tmp")).toBe("D:\\tmp");
    expect(localPaths.resolve("C:\\Users", "\\\\srv")).toBe("C:\\srv");
    expect(localPaths.resolve("C:\\Users", "\\\\srv\\share\\a")).toBe("\\\\srv\\share\\a");
  });

  it("isAbsolute", () => {
    expect(localPaths.isAbsolute("/a")).toBe(true);
    expect(localPaths.isAbsolute("C:\\")).toBe(true);
    expect(localPaths.isAbsolute("")).toBe(false);
    expect(localPaths.isAbsolute("docs")).toBe(false);
    expect(remotePaths.isAbsolute("/")).toBe(true);
    expect(remotePaths.isAbsolute("")).toBe(false);
  });
});

describe("review 4-6 paths", () => {
  it("UNC with forward slashes on a Windows base", () => {
    expect(localPaths.resolve("C:\\x", "//srv/share")).toBe("\\\\srv\\share\\");
    expect(localPaths.resolve("C:\\x", "//srv/share/a/b/")).toBe("\\\\srv\\share\\a\\b");
    expect(localPaths.resolve("\\\\srv\\share\\d", "//other/s/x")).toBe("\\\\other\\s\\x");
  });

  it("//srv/share on a posix base stays a posix path", () => {
    expect(localPaths.resolve("/home", "//srv/share")).toBe("/srv/share");
  });

  it("C:name with an unknown base explains the format", () => {
    expect(() => localPaths.resolve("", "C:foo")).toThrow(/C:папка/);
    expect(() => localPaths.resolve("C:\\x", "C:foo")).toThrow(/C:папка/);
    expect(() => localPaths.resolve("", "docs")).toThrow(/абсолютный/);
  });
});
