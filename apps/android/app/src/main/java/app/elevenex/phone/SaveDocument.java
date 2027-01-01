package app.elevenex.phone;

import android.app.Activity;
import android.content.ComponentName;
import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.net.Uri;
import android.os.CancellationSignal;
import android.os.ParcelFileDescriptor;
import android.os.Process;
import android.provider.DocumentsContract;
import android.system.ErrnoException;
import android.system.Os;
import android.system.OsConstants;

import java.io.IOException;
import java.util.concurrent.atomic.AtomicReference;

/** ACTION_CREATE_DOCUMENT grants access to one result. Never retain a grant or delete a provider file. */
final class SaveDocument implements SaveTransfer.Target {
    private static final int WRITE = Intent.FLAG_GRANT_WRITE_URI_PERMISSION;
    interface Opener {
        ParcelFileDescriptor open(CancellationSignal signal) throws IOException;
    }

    private final Opener opener;
    private final int total;
    private final CancellationSignal cancellation = new CancellationSignal();
    private final AtomicReference<ParcelFileDescriptor> descriptor = new AtomicReference<>();

    static Intent request(ExportEvent.Offer offer) {
        return new Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
                .setType(offer.mime()).putExtra(Intent.EXTRA_TITLE, offer.basename()).addFlags(WRITE);
    }

    private static boolean resolve(Context context, Intent intent) {
        ResolveInfo picker = context.getPackageManager().resolveActivity(intent,
                PackageManager.MATCH_DEFAULT_ONLY | PackageManager.MATCH_SYSTEM_ONLY
                        | PackageManager.GET_RESOLVED_FILTER);
        if (picker == null || picker.activityInfo == null || !picker.activityInfo.exported
                || picker.filter == null || !picker.filter.hasAction(Intent.ACTION_CREATE_DOCUMENT)
                || (picker.activityInfo.applicationInfo.flags & ApplicationInfo.FLAG_SYSTEM) == 0) return false;
        intent.setComponent(new ComponentName(picker.activityInfo.packageName, picker.activityInfo.name));
        return true;
    }

    static boolean available(Context context) {
        try {
            for (String mime : new String[]{"text/plain", "application/octet-stream"}) {
                if (!resolve(context, new Intent(Intent.ACTION_CREATE_DOCUMENT)
                        .addCategory(Intent.CATEGORY_OPENABLE).setType(mime))) return false;
            }
            return true;
        } catch (RuntimeException unavailable) {
            return false;
        }
    }

    static boolean launch(Activity activity, ExportEvent.Offer offer, int code) {
        try {
            Intent intent = request(offer);
            if (!resolve(activity, intent)) return false;
            activity.startActivityForResult(intent, code);
            return true;
        } catch (RuntimeException unavailable) {
            return false;
        }
    }

    static SaveDocument selected(Context context, Intent data, int total) {
        try {
            if (data == null || data.getClipData() != null || data.getSelector() != null
                    || data.hasExtra(Intent.EXTRA_STREAM) || data.getBooleanExtra(Intent.EXTRA_ALLOW_MULTIPLE, false)
                    || (data.getFlags() & WRITE) == 0
                    || (data.getFlags() & Intent.FLAG_GRANT_PREFIX_URI_PERMISSION) != 0) return null;
            Uri uri = data.getData();
            if (uri == null || uri.toString().length() > 8192 || !"content".equals(uri.getScheme())
                    || uri.getEncodedAuthority() == null || !uri.getEncodedAuthority().matches("[a-zA-Z0-9._-]+")
                    || uri.getEncodedQuery() != null || uri.getEncodedFragment() != null
                    || DocumentsContract.isTreeUri(uri) || !DocumentsContract.isDocumentUri(context, uri)
                    || DocumentsContract.getDocumentId(uri).isEmpty()
                    || context.checkUriPermission(uri, Process.myPid(), Process.myUid(), WRITE)
                    != PackageManager.PERMISSION_GRANTED) return null;
            ContentResolver resolver = context.getContentResolver();
            return new SaveDocument(signal -> resolver.openFileDescriptor(uri, "wt", signal), total);
        } catch (RuntimeException invalid) {
            return null;
        }
    }

    SaveDocument(Opener opener, int total) {
        this.opener = opener;
        this.total = total;
    }

    @Override public void open() throws IOException {
        ParcelFileDescriptor file = opener.open(cancellation);
        if (file == null) throw new IOException();
        descriptor.set(file);
        // A provider can ignore cancellation and return a descriptor after abort().
        if (cancellation.isCanceled()) {
            abort();
            throw new IOException();
        }
    }

    @Override public void write(byte[] bytes, int start, int count) throws IOException {
        ParcelFileDescriptor file = descriptor.get();
        if (file == null) throw new IOException();
        try {
            cancellation.throwIfCanceled();
            if (Os.write(file.getFileDescriptor(), bytes, start, count) != count) throw new IOException();
        } catch (ErrnoException error) {
            throw new IOException(error);
        }
    }

    @Override public boolean complete() throws IOException {
        ParcelFileDescriptor file = descriptor.get();
        if (file == null) throw new IOException();
        try {
            // A pipe accepting the last byte does not confirm the provider received the file.
            boolean regular = OsConstants.S_ISREG(Os.fstat(file.getFileDescriptor()).st_mode);
            if (regular) Os.fsync(file.getFileDescriptor());
            if (file.canDetectErrors()) file.checkError();
            boolean verified = regular && file.getStatSize() == total;
            if (!descriptor.compareAndSet(file, null)) throw new IOException();
            file.close();
            return verified;
        } catch (ErrnoException error) {
            throw new IOException(error);
        }
    }

    @Override public void abort() {
        try {
            cancellation.cancel();
        } catch (RuntimeException ignored) {
            // Still close an already returned descriptor if the remote cancellation fails.
        }
        ParcelFileDescriptor file = descriptor.getAndSet(null);
        if (file == null) return;
        try {
            file.closeWithError("Save interrupted");
        } catch (IOException | RuntimeException ignored) {
            // The provider may already have gone away. No retry or delete.
        }
    }
}
