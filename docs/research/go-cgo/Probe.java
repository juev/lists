import java.util.Arrays;
import java.util.Base64;

public final class Probe {
    private static native int rename(byte[] path, byte[] id, byte[] title);

    private static byte[] utf8z(String s) {
        byte[] bytes = Base64.getDecoder().decode(s);
        return Arrays.copyOf(bytes, bytes.length + 1);
    }

    public static void main(String[] args) {
        if (args.length != 4) System.exit(2);
        System.load(args[0]);
        System.exit(rename(utf8z(args[1]), utf8z(args[2]), utf8z(args[3])));
    }
}
