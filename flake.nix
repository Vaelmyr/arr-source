{
  description = "arr-source - development environment";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
  };

  outputs =
    { self, nixpkgs }:
    let
      systems = [
        "x86_64-linux"
        "aarch64-linux"
        "x86_64-darwin"
        "aarch64-darwin"
      ];
      forAllSystems = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
    in
    {
      devShells = forAllSystems (pkgs: {
        default = pkgs.mkShell {
          packages = with pkgs; [
            # Runtime / package manager
            nodejs_24
            bun

            # Download pipeline (ffmpeg + ffprobe)
            ffmpeg

            # Prisma schema-engine (prisma migrate)
            prisma-engines_7
          ];

          # Prisma has no prebuilt engines for NixOS: use the schema-engine from
          # nixpkgs (needed by `prisma migrate`). Keep its major/minor in sync
          # with the `prisma` version in package.json.
          PRISMA_SCHEMA_ENGINE_BINARY = "${pkgs.prisma-engines_7}/bin/schema-engine";
          PRISMA_ENGINES_CHECKSUM_IGNORE_MISSING = "1";
        };
      });
    };
}
