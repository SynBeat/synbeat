param(
    [Parameter(Mandatory=$true)][string]$Executable,
    [Parameter(Mandatory=$true)][string]$Icon
)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;

public static class WindowsAppIcon {
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    private static extern IntPtr BeginUpdateResource(string executable, bool deleteExisting);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    private static extern bool UpdateResource(IntPtr handle, IntPtr type, IntPtr name, ushort language, byte[] data, uint size);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    private static extern bool EndUpdateResource(IntPtr handle, bool discard);

    public static void Set(string executable, string icon) {
        byte[] file = File.ReadAllBytes(icon);
        using (var input = new BinaryReader(new MemoryStream(file)))
        using (var groupBytes = new MemoryStream())
        using (var group = new BinaryWriter(groupBytes)) {
            ushort reserved = input.ReadUInt16();
            ushort type = input.ReadUInt16();
            ushort count = input.ReadUInt16();
            if (reserved != 0 || type != 1 || count == 0 || count > 64) throw new InvalidDataException("Invalid ICO header.");
            group.Write(reserved);
            group.Write(type);
            group.Write(count);

            IntPtr handle = BeginUpdateResource(executable, false);
            if (handle == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
            bool commit = false;
            try {
                for (int index = 0; index < count; index++) {
                    group.Write(input.ReadBytes(8));
                    int size = input.ReadInt32();
                    int offset = input.ReadInt32();
                    if (size <= 0 || offset < 0 || offset > file.Length - size) throw new InvalidDataException("Invalid ICO entry.");
                    ushort imageId = (ushort)(60000 + index);
                    group.Write(size);
                    group.Write(imageId);
                    var image = new byte[size];
                    Buffer.BlockCopy(file, offset, image, 0, size);
                    Write(handle, 3, imageId, image);
                }
                // The first numeric group is the default icon shown by Explorer.
                Write(handle, 14, 1, groupBytes.ToArray());
                commit = true;
            } finally {
                if (!EndUpdateResource(handle, !commit) && commit) throw new Win32Exception(Marshal.GetLastWin32Error());
            }
        }
    }

    private static void Write(IntPtr handle, int kind, int id, byte[] bytes) {
        if (!UpdateResource(handle, (IntPtr)kind, (IntPtr)id, 0, bytes, (uint)bytes.Length))
            throw new Win32Exception(Marshal.GetLastWin32Error());
    }
}
'@
[WindowsAppIcon]::Set($Executable, $Icon)
